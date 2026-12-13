#ifndef OWN_SUPERVISOR_PROTOCOL_H
#define OWN_SUPERVISOR_PROTOCOL_H
#define OWN_PROTOCOL 2
#define OWN_MAGIC 0x42414f32u
#define OWN_MAX_PAYLOAD 4096
#define OWN_HEADER 16
#define OWN_GUARD_HEADER "BRAZIK_OWN_GUARD_V2\n"
#define OWN_TERMINAL_HEADER "BRAZIK_OWN_TERMINAL_V2\n"
#define OWN_TERMINAL_STATE "STOPPED_REAPED\n"
#define OWN_TERMINAL_COMMIT "COMMIT-V2\n"
enum own_message { OWN_GUARD_READY=1, OWN_REGISTER=2, OWN_SLOT_ACK=3, OWN_BEGIN=4, OWN_STARTED=5, OWN_EXPIRY=6, OWN_EXPIRY_ACK=7, OWN_STOP=8, OWN_STOPPED=9, OWN_PURGE=10, OWN_PURGED=11, OWN_CLOSE=12, OWN_CLOSED=13, OWN_FAILED=14 };
/* All fields are fixed-size ASCII, NUL terminated, zero padded. No paths/PIDs
 * supplied by a caller: the basename and namespace are generated from epoch. */
struct own_registration {
 char epoch[37], generation[24], nonce[65], binding[65], inventory[65];
 char basename[80], dev[24], ino[24], lifetime[65];
};
#define OWN_REGISTRATION_SIZE 449
#endif
