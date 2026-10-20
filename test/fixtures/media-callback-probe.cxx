#include <atomic>
#include <cstdint>
#include <cstdio>
#include <mutex>
#include <string>

using ULONG = uint32_t;
using REFIID = int;
#define STDMETHODIMP int
#define STDMETHODIMP_(T) T
#define STDMETHODCALLTYPE
#define __uuidof(T) uuid_##T
constexpr int uuid_IUnknown = 1, uuid_IMFPMediaPlayerCallback = 2;
constexpr int E_POINTER = -1, E_NOINTERFACE = -2, S_OK = 0;
struct MFP_EVENT_HEADER {};
struct IMFPMediaPlayerCallback
{
    virtual int QueryInterface(int, void**) = 0;
    virtual ULONG AddRef() = 0;
    virtual ULONG Release() = 0;
    virtual void OnMediaPlayerEvent(MFP_EVENT_HEADER*) = 0;
};
namespace osl
{
using Mutex = std::recursive_mutex;
using MutexGuard = std::lock_guard<Mutex>;
}
struct Player
{
    int events = 0;
    void OnMediaPlayerEvent(MFP_EVENT_HEADER*) { ++events; }
};

#include "callback.inc"

#define REQUIRE(condition) \
    do { if (!(condition)) { std::fprintf(stderr, "%s\n", #condition); return 17; } } while (false)

int main(int argc, char** argv)
{
    REQUIRE(argc == 2);
    const std::string scenario = argv[1];
    Player player;
    auto* callback = new MediaPlayerCallback(player);
    MFP_EVENT_HEADER event;
    if (scenario == "owner-first")
    {
        REQUIRE(callback->AddRef() == 2);
        callback->OnMediaPlayerEvent(&event);
        REQUIRE(player.events == 1);
        callback->detachOwner();
        REQUIRE(callback->Release() == 1);
        callback->OnMediaPlayerEvent(&event);
        REQUIRE(player.events == 1);
        REQUIRE(callback->Release() == 0);
    }
    else if (scenario == "player-first")
    {
        REQUIRE(callback->AddRef() == 2);
        REQUIRE(callback->Release() == 1);
        callback->detachOwner();
        REQUIRE(callback->Release() == 0);
    }
    else if (scenario == "creation-failed")
    {
        callback->detachOwner();
        REQUIRE(callback->Release() == 0);
    }
    else if (scenario == "interfaces")
    {
        void* object = nullptr;
        REQUIRE(callback->QueryInterface(uuid_IUnknown, nullptr) == E_POINTER);
        REQUIRE(callback->QueryInterface(uuid_IUnknown, &object) == S_OK);
        REQUIRE(object == static_cast<IMFPMediaPlayerCallback*>(callback));
        REQUIRE(callback->Release() == 1);
        REQUIRE(callback->QueryInterface(uuid_IMFPMediaPlayerCallback, &object) == S_OK);
        REQUIRE(object == static_cast<IMFPMediaPlayerCallback*>(callback));
        REQUIRE(callback->Release() == 1);
        REQUIRE(callback->QueryInterface(3, &object) == E_NOINTERFACE);
        REQUIRE(object == nullptr);
        callback->detachOwner();
        REQUIRE(callback->Release() == 0);
    }
    else
        return 2;
}
