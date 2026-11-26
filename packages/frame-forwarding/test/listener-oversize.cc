// Sends one Mach message larger than the receiver's receive buffer straight to the listener port named by a TX
// credential, without a hello, and exits 0 once the kernel accepted it.
//
//   listener-oversize <tx>
//
// The credential is `1|<pid>|<token>|<service name>`; only the service name is used.
#include <mach/mach.h>
#include <servers/bootstrap.h>
#include <cstdio>
#include <string>

int main(int argc, char** argv) {
  if (argc != 2) return 2;
  const std::string tx(argv[1]);
  const auto name = tx.rfind('|');
  if (name == std::string::npos) { std::fprintf(stderr, "invalid credential\n"); return 2; }
  mach_port_t listener = MACH_PORT_NULL;
  if (bootstrap_look_up(bootstrap_port, tx.c_str() + name + 1, &listener) != KERN_SUCCESS) {
    std::fprintf(stderr, "listener lookup failed\n"); return 3;
  }
  static struct { mach_msg_header_t header; char payload[64 * 1024]; } message;
  message.header.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, 0);
  message.header.msgh_size = sizeof(message);
  message.header.msgh_remote_port = listener;
  const auto sent = mach_msg(&message.header, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof(message), 0, MACH_PORT_NULL, 5000,
    MACH_PORT_NULL);
  mach_port_deallocate(mach_task_self(), listener);
  if (sent != KERN_SUCCESS) { std::fprintf(stderr, "send failed: 0x%x\n", sent); return 4; }
  return 0;
}
