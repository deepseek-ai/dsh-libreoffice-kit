// Reproduce both ordinary Win32 races at their API boundary without depending on OS scheduling:
// an observed instance was taken before CreateFile, or the last instance briefly disappeared.
#define NOMINMAX
#include <windows.h>
#include <cstdio>
#include <string>

namespace {
int waits = 0, opens = 0;
BOOL WINAPI scripted_wait(LPCSTR name, DWORD timeout) {
  if (++waits == 1) { SetLastError(ERROR_FILE_NOT_FOUND); return FALSE; }
  return WaitNamedPipeA(name, timeout);
}
HANDLE WINAPI scripted_open(LPCSTR name, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES sa, DWORD creation,
                            DWORD flags, HANDLE template_file) {
  ++opens;
  if (opens <= 2) {
    SetLastError(opens == 1 ? ERROR_PIPE_BUSY : ERROR_FILE_NOT_FOUND);
    return INVALID_HANDLE_VALUE;
  }
  return CreateFileA(name, access, share, sa, creation, flags, template_file);
}
}
#define WaitNamedPipeA scripted_wait
#define CreateFileA scripted_open
#include "../src/transport.cc"
#undef CreateFileA
#undef WaitNamedPipeA

int main() {
  using namespace dsh_frame_forwarding;
  Endpoint endpoint{process_id(), {}, "\\\\.\\pipe\\kit-backlog-retry-" + std::to_string(process_id())};
  auto server = CreateNamedPipeA(endpoint.name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
    PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 4096, 0, nullptr);
  if (server == INVALID_HANDLE_VALUE) return 2;
  int result = 1;
  try {
    auto client = connect_channel(endpoint);
    if (client->peer_pid() == endpoint.pid && waits == 4 && opens == 3) result = 0;
  } catch (const std::exception& ex) { std::fprintf(stderr, "%s\n", ex.what()); }
  CloseHandle(server);
  if (result) std::fprintf(stderr, "WaitNamedPipe calls: %d; CreateFile calls: %d\n", waits, opens);
  return result;
}
