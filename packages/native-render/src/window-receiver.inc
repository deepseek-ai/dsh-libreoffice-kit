  void return_window_source(GpuJob& job) {
    if (!job.event->resource) return;
    Packet packet; packet.kind = dsh_render::release; packet.frame_id = ledger->release_source(job.event->delivery);
    job.event->resource = 0;
    if (!enqueue(packet)) throw std::runtime_error("Cannot return native window source credit");
  }
  void window_loop() {
    std::shared_ptr<RelayTexture> image, migration_image;
    std::shared_ptr<RelayReadback> temporary;
    std::shared_ptr<RelayDevice> migration_device;
    std::shared_ptr<WindowSwapchain> swapchain;
    std::unique_ptr<GpuJob> reading, pending, active;
    Packet current;
    std::string current_source, target_adapter;
    bool upload_pending = false, image_pending = false, buffer_pending = false, flip_ready = false, redraw = false, valid_image = false;
    bool occluded = false, migrating = false, migration_uploading = false, capturing = false;
    bool rebuild_waiting = false;
    uint64_t revision = 0;
    auto deadline = (std::chrono::steady_clock::time_point::max)();
    const auto finish_capture = [&](const std::string& error) {
      std::lock_guard<std::mutex> lock(capture_mutex);
      if (capture_work && !capture_work->finished) { capture_work->error = error; capture_work->finished = true; uv_async_send(&done); }
    };
    const auto drop_pending = [&] {
      if (pending && pending->event->resource) return_window_source(*pending);
      pending.reset();
    };
    for (;;) {
      WindowState state;
      try {
        if (stopped) break;
        state = window_state(window);
        if (state.revision != revision) { occluded = false; revision = state.revision; if (image && state.visible) redraw = true; }
        bool capture_expired;
        {
          std::lock_guard<std::mutex> lock(capture_mutex);
          capture_expired = capture_work && !capture_work->finished && !capturing &&
            std::chrono::steady_clock::now() >= capture_work->deadline;
        }
        if (capture_expired) finish_capture("Native screenshot timed out waiting for presentation");
        std::string diagnostic;
        if (reading) {
          if (std::chrono::steady_clock::now() >= reading->event->deadline) throw std::runtime_error("Native window source readback timed out");
          const auto complete = relay_readback_ready(reading->staging->texture, false, diagnostic);
          if (complete < 0) throw std::runtime_error(diagnostic);
          if (complete > 0) { return_window_source(*reading); drop_pending(); pending = std::move(reading); }
        }
        if (temporary) {
          if (std::chrono::steady_clock::now() >= deadline) throw std::runtime_error("Native window image readback timed out");
          const auto complete = relay_readback_ready(temporary, false, diagnostic);
          if (complete < 0) throw std::runtime_error(diagnostic);
          if (complete > 0 && capturing) {
            CaptureWork* work;
            { std::lock_guard<std::mutex> lock(capture_mutex); work = capture_work.get(); }
            const auto encoded = window_png(temporary, current.width, current.height, work->png, diagnostic);
            if (encoded != 0) {
              work->packet = current; work->adapter = current_source; work->presentation_adapter = target_adapter;
              if (encoded < 0) work->error = diagnostic;
              work->finished = true; temporary.reset(); capturing = false; uv_async_send(&done);
            }
          } else if (complete > 0 && migrating && !migration_uploading) {
            const auto uploaded = relay_upload(temporary, current.width, current.height, target_adapter,
              migration_device, migration_image, deadline, stopped, diagnostic);
            if (uploaded < 0) throw std::runtime_error(diagnostic);
            migration_uploading = uploaded > 0;
          }
        }
        if (migration_uploading) {
          const auto complete = relay_advance(migration_image, stopped, deadline, diagnostic);
          if (complete < 0) throw std::runtime_error(diagnostic);
          if (complete > 0) {
            image = std::move(migration_image); relay_device = std::move(migration_device); temporary.reset();
            migrating = false; migration_uploading = false; valid_image = false; redraw = true;
          }
        }
        if (upload_pending) {
          if (std::chrono::steady_clock::now() >= deadline) throw std::runtime_error("Native window image upload timed out");
          const auto& packet = active->event->packet;
          const auto submitted = relay_upload(active->staging->texture, packet.width, packet.height, target_adapter,
            relay_device, image, deadline, stopped, diagnostic);
          if (submitted < 0) throw std::runtime_error(diagnostic);
          if (submitted > 0) { active->staging.reset(); upload_pending = false; image_pending = true; }
        }
        if (image_pending || buffer_pending) {
          const auto complete = relay_advance(image, stopped, deadline, diagnostic);
          if (complete < 0) throw std::runtime_error(diagnostic);
          if (complete > 0 && image_pending) {
            image_pending = false;
            if (active->event->resource) { relay_forget_source(image); return_window_source(*active); }
            current = active->event->packet; current_source = active->event->adapter; redraw = true;
          } else if (complete > 0 && buffer_pending) {
            buffer_pending = false;
            if (state.visible) {
              const auto presented = window_present(swapchain, diagnostic);
              if (presented < 0) throw std::runtime_error(diagnostic);
              flip_ready = presented == 0; occluded = presented == 0;
              if (presented > 0) {
                valid_image = true; redraw = false;
                auto event = new Event; event->type = "presented"; event->packet = current;
                event->adapter = current_source; event->presentation_adapter = target_adapter; emit(event);
              }
            }
            active.reset();
          }
        }
        if (!upload_pending && !image_pending && !buffer_pending && !temporary && !migrating) {
          if (image && (state.adapter != target_adapter || !window_factory_current(swapchain))) {
            rebuild_waiting = swapchain && !flip_ready && !window_flip_complete(swapchain);
            if (!rebuild_waiting) {
              // Free both flip buffers before the temporary migration staging and new retained image are allocated.
              swapchain.reset(); flip_ready = false;
              deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(readback_timeout);
              if (!relay_readback_image(image, temporary, diagnostic)) throw std::runtime_error(diagnostic);
              target_adapter = state.adapter; migrating = true;
            }
          } else {
            rebuild_waiting = false;
            bool capture_requested;
            std::chrono::steady_clock::time_point capture_deadline;
            {
              std::lock_guard<std::mutex> lock(capture_mutex);
              capture_requested = capture_work && !capture_work->finished;
              if (capture_requested) capture_deadline = capture_work->deadline;
            }
            if (capture_requested) {
              if (valid_image) {
                deadline = capture_deadline;
                if (!relay_readback_image(image, temporary, diagnostic)) throw std::runtime_error(diagnostic);
                capturing = true;
              } else if (!active && !redraw) finish_capture("Native presentation has no retained successfully presented image");
            }
          }
        }
        if (state.visible && !occluded && !temporary && !migrating && !rebuild_waiting) {
          if (image && !swapchain) {
            if (!window_swapchain(state.handle, image, current.width, current.height, swapchain, diagnostic)) throw std::runtime_error(diagnostic);
            flip_ready = false;
          }
          if (swapchain && !flip_ready && WaitForSingleObject(reinterpret_cast<HANDLE>(window_latency_event(swapchain)), 0) == WAIT_OBJECT_0) flip_ready = true;
          if (redraw && image && !upload_pending && !image_pending && !buffer_pending && flip_ready) {
            deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(readback_timeout);
            if (!window_copy(swapchain, image, diagnostic)) throw std::runtime_error(diagnostic);
            buffer_pending = true;
          }
          if (pending && !active && !image_pending && !buffer_pending && !redraw && (!swapchain || flip_ready)) {
            auto& job = *pending; const auto& packet = job.event->packet;
            if (!job.staging && job.event->adapter != state.adapter) {
              auto staging = available_slot(relay_staging);
              if (!reading && staging) {
                job.staging = staging;
                job.event->deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(readback_timeout);
                if (!relay_readback_begin(job.event->resource, packet.width, packet.height, staging->texture, diagnostic, job.event->deadline)) throw std::runtime_error(diagnostic);
                reading = std::move(pending);
                continue;
              }
            } else {
              deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(readback_timeout);
              if (image && (current.width != packet.width || current.height != packet.height)) {
                swapchain.reset(); flip_ready = false; image.reset();
              }
              target_adapter = state.adapter;
              if (!job.staging && !relay_begin(job.event->resource, packet.width, packet.height, target_adapter,
                deadline, stopped, relay_device, image, diagnostic)) throw std::runtime_error(diagnostic);
              upload_pending = !!job.staging;
              image_pending = !upload_pending;
              active = std::move(pending); valid_image = false;
              // Dimensions are needed when the first image creates its swapchain, before its source fence completes.
              current = packet;
              if (upload_pending) continue;
            }
          }
          GpuJob next; bool found = false;
          std::shared_ptr<RelayStaging> staging;
          const bool cross_adapter = ledger->connected && producer_adapter != state.adapter;
          if (cross_adapter && !reading) staging = available_slot(relay_staging);
          {
            std::lock_guard<std::mutex> lock(jobs_mutex);
            if ((!cross_adapter && !reading) || staging) {
              uint64_t newest = 0;
              for (const auto& job : jobs) if (job.event) newest = job.event->delivery;
              for (auto job = jobs.begin(); job != jobs.end();) {
                if (!job->event || job->event->delivery == newest) { ++job; continue; }
                return_window_source(*job); job = jobs.erase(job);
              }
            }
            if (!jobs.empty() && (jobs.front().retirement || (!cross_adapter && !reading) || staging)) {
              next = std::move(jobs.front()); jobs.pop_front(); found = true;
            }
          }
          if (found) {
            if (next.retirement) ledger->budget->release(next.retirement);
            else {
              auto& event = *next.event; const auto& packet = event.packet;
              event.deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(readback_timeout);
              if (!resource_dimensions(event.resource, packet.width, packet.height, packet.stride, diagnostic, event.adapter)) throw std::runtime_error(diagnostic);
              if (event.adapter != producer_adapter) throw std::runtime_error("Native texture adapter differs from producer handshake");
              if (cross_adapter) {
                next.staging = staging;
                if (!relay_readback_begin(event.resource, packet.width, packet.height, staging->texture, diagnostic, event.deadline)) throw std::runtime_error(diagnostic);
                reading = std::make_unique<GpuJob>(std::move(next));
              } else { drop_pending(); pending = std::make_unique<GpuJob>(std::move(next)); }
            }
            continue;
          }
        }
      } catch (const std::exception& exception) { if (!stopped) fail(exception.what()); stop(); continue; }
      std::vector<HANDLE> waits{jobs_event};
      int64_t wait_ns = INT64_MAX;
      const auto add = [&](uintptr_t event, std::chrono::steady_clock::time_point expires) {
        if (event) waits.push_back(reinterpret_cast<HANDLE>(event));
        else wait_ns = std::min<int64_t>(wait_ns, 1000000);
        wait_ns = std::min<int64_t>(wait_ns, std::chrono::duration_cast<std::chrono::nanoseconds>(expires - std::chrono::steady_clock::now()).count());
      };
      {
        std::lock_guard<std::mutex> lock(jobs_mutex); ResetEvent(jobs_event);
        if (stopped || (state.visible && !occluded && !temporary && !migrating && !rebuild_waiting && !jobs.empty() &&
            (jobs.front().retirement || (!reading && (producer_adapter == state.adapter || available_slot(relay_staging)))))) continue;
      }
      // Capture and UI updates use the same event; recheck their state after resetting it.
      try { if (window_state(window).revision != revision) continue; }
      catch (const std::exception& exception) { fail(exception.what()); stop(); continue; }
      {
        std::lock_guard<std::mutex> lock(capture_mutex);
        if (capture_work && !capture_work->finished && !capturing) {
          if (!upload_pending && !image_pending && !buffer_pending && !temporary && !migrating && !rebuild_waiting &&
              (valid_image || (!active && !redraw))) continue;
          wait_ns = std::min<int64_t>(wait_ns, std::chrono::duration_cast<std::chrono::nanoseconds>(
            capture_work->deadline - std::chrono::steady_clock::now()).count());
        }
      }
      if (reading) add(relay_readback_event(reading->staging->texture), reading->event->deadline);
      if (upload_pending) add(0, deadline);
      if (image_pending || buffer_pending) add(relay_completion_event(image), deadline);
      if (temporary && !migration_uploading) add(relay_readback_event(temporary), deadline);
      if (migration_uploading) add(relay_completion_event(migration_image), deadline);
      if (rebuild_waiting) waits.push_back(reinterpret_cast<HANDLE>(window_latency_event(swapchain)));
      if (occluded && swapchain) waits.push_back(reinterpret_cast<HANDLE>(window_occlusion_event(swapchain)));
      if (state.visible && !occluded && !temporary && !migrating && !rebuild_waiting && (pending || redraw || active)) {
        if (swapchain && !flip_ready) waits.push_back(reinterpret_cast<HANDLE>(window_latency_event(swapchain)));
        else if (!reading && !upload_pending && !image_pending && !buffer_pending) continue;
      }
      if (wait_ns != INT64_MAX) {
        LARGE_INTEGER due; due.QuadPart = -std::max<int64_t>(1, wait_ns / 100);
        if (!SetWaitableTimer(retry_timer, &due, 0, nullptr, nullptr, FALSE)) { fail("Native window GPU retry timer failed"); stop(); continue; }
        waits.push_back(retry_timer);
      }
      const auto result = WaitForMultipleObjects(static_cast<DWORD>(waits.size()), waits.data(), FALSE, INFINITE);
      if (result == WAIT_FAILED) { fail("Native window worker wait failed"); stop(); }
      else if (result >= WAIT_OBJECT_0 && result < WAIT_OBJECT_0 + waits.size() &&
          waits[result - WAIT_OBJECT_0] == reinterpret_cast<HANDLE>(window_latency_event(swapchain))) flip_ready = true;
      else if (result >= WAIT_OBJECT_0 && result < WAIT_OBJECT_0 + waits.size() &&
          waits[result - WAIT_OBJECT_0] == reinterpret_cast<HANDLE>(window_occlusion_event(swapchain))) {
        std::string diagnostic; const auto ready = window_occlusion_test(swapchain, diagnostic);
        if (ready < 0) { fail(diagnostic.c_str()); stop(); }
        else if (ready > 0) { occluded = false; redraw = true; }
      }
    }
    // Cancellation never releases a texture while either device can still read or write it.
    std::string diagnostic; bool reported = false;
    const auto cleanup_deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(readback_timeout);
    for (;;) {
      bool idle = relay_gpu_idle(image, diagnostic) && relay_gpu_idle(migration_image, diagnostic);
      if (swapchain && !flip_ready && !window_flip_complete(swapchain)) idle = false;
      else flip_ready = true;
      if (temporary && relay_readback_ready(temporary, true, diagnostic) <= 0) idle = false;
      for (auto& slot : relay_staging) if (relay_readback_ready(slot->texture, true, diagnostic) <= 0) idle = false;
      if (idle) break;
      if (!reported && std::chrono::steady_clock::now() >= cleanup_deadline) {
        reported = true; fail("Native window GPU cleanup is stalled; resources and budget remain retained");
      }
      std::vector<HANDLE> waits;
      for (auto event : {relay_completion_event(image), relay_completion_event(migration_image), relay_readback_event(temporary)})
        if (event) waits.push_back(reinterpret_cast<HANDLE>(event));
      for (auto& slot : relay_staging) if (auto event = relay_readback_event(slot->texture)) waits.push_back(reinterpret_cast<HANDLE>(event));
      if (swapchain && !flip_ready) waits.push_back(reinterpret_cast<HANDLE>(window_latency_event(swapchain)));
      LARGE_INTEGER due; due.QuadPart = -50000;
      if (!SetWaitableTimer(retry_timer, &due, 0, nullptr, nullptr, FALSE)) { std::this_thread::sleep_for(std::chrono::milliseconds(5)); continue; }
      waits.push_back(retry_timer);
      const auto completed = WaitForMultipleObjects(static_cast<DWORD>(waits.size()), waits.data(), FALSE, INFINITE);
      if (completed >= WAIT_OBJECT_0 && completed < WAIT_OBJECT_0 + waits.size() &&
          waits[completed - WAIT_OBJECT_0] == reinterpret_cast<HANDLE>(window_latency_event(swapchain))) flip_ready = true;
    }
    finish_capture("Native presentation closed before capture completed");
    swapchain.reset(); image.reset(); migration_image.reset(); temporary.reset(); relay_device.reset(); migration_device.reset();
    reading.reset(); pending.reset(); active.reset();
    std::deque<GpuJob> remaining;
    { std::lock_guard<std::mutex> lock(jobs_mutex); remaining.swap(jobs); }
    for (auto& job : remaining) if (job.retirement) ledger->budget->release(job.retirement);
    {
      std::lock_guard<std::mutex> lock(ledger->mutex); relay_staging.clear();
      for (auto& reservation : window_capacity) ledger->budget->release(reservation);
      window_capacity.clear();
    }
    clear_validation_device();
  }
