// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * core.link — serves the control protocol of contract/tinkerglass-control.proto
 * (docs/architecture.md, "Control link"): on the two control interfaces of the tinkerglass USB mode
 * ("control 0" and "control 1"), or to one client on an abstract Unix socket.
 *
 *   tinkerglass_link <version dir>     started by tgd with every session (like the hub)
 *   tinkerglass_link --socket <name>   started by a host over ADB, from its own bundle (in the
 *                                      temp folder): the same frames and requests, for whatever
 *                                      version is installed (or none), to the one client that
 *                                      connects to @<name> (adb forward); prints "listening <name>"
 *                                      once it may; ends with that client, when nobody connects
 *                                      in time, or when stdin (the host's ADB shell) closes
 *
 * Why its own process: tgd stays small (it is the safety-critical part), tg-usbd only holds
 * the interfaces' ep0 and outlives sessions (restarting it unbinds USB, and it keeps the binary
 * of the boot until the next boot), and the requests need a session anyway (Launch goes through
 * core.menu in the UI). A crash here closes the two control interfaces and nothing else; tgd
 * restarts it.
 *
 * Requests: launch, status (with tgd's), settings (through the writer every client shares,
 * tgc_cfg_*), files (read anything readable here; write anywhere but /system and /vendor, whole
 * files only: next to it, then renamed), disk usage, UI reload, reboot or power-off, and every
 * change a host makes: install (a stage in the temp folder, commit, settle, revert), start, stop,
 * boot start, rollback, uninstall, the USB mode, natartos. Changes run `tgd <command>` (tgd stays
 * the only writer of /vendor and boot start): the installed version's tgd, the stage's for a
 * commit; its line is the answer's message, its log lines are Progress events while it runs.
 * Events: a subscriber hears when the session's state or a mod's settings changed, and gets the
 * log's new lines (an event thread per interface looks twice a second).
 *
 * One thread per interface: open the two endpoint files (ep1 host to goggles, ep2 goggles to
 * host; tg-usbd holds ep0), read one framed message per transfer, answer, repeat; reopen after
 * an error. A request is answered before the next one is read, so a client sees its answers in
 * order. Launch leaves core.menu a launch request (tg_request.h; the path of a menu tap) and
 * waits for the app to report ready (`ready` with its pid in its run dir).
 *
 * --socket runs in the ADB shell's domain (su), the interfaces in the session's (dji_services): the
 * same code, other permissions. --socket first makes SELinux permissive (it refuses to serve when
 * that does not take: nothing of ours works under enforcing from the ADB shell). Not stdin and stdout: Windows' adb.exe translates them as text
 * (0x1a ends its stdin, LF becomes CRLF); a forwarded socket carries bytes as they are.
 *
 * Host test builds (-DTG_HOST) put every device path under $TG_ROOT (tgc_path).
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <poll.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#include "pb_decode.h"
#include "pb_encode.h"
#include "tg_request.h"
#include "tgc.h"
#include "tinkerglass-control.pb.h"
#include "tgd.h"

#ifndef TG_BUILD_VERSION
#define TG_BUILD_VERSION "dev"
#endif

#define NIF 2
#define FRAME_MAGIC 'T'
#define FRAME_VERSION 1
#define FRAME_HDR 8
#define PAYLOAD_MAX TG_LIMIT_LINK_PAYLOAD_MAX
#define PACKET 512                       /* high-speed bulk packets; a multiple of it gets a ZLP */
#define BUF_CAP (((FRAME_HDR + PAYLOAD_MAX + PACKET - 1) / PACKET + 1) * PACKET)
#define MAX_ENTRIES 32
#define MAX_ARGS_TOTAL 12
#define PROTOCOL _tinkerglass_control_v1_Protocol_MAX   /* the schema's highest: the one spoken */

typedef tinkerglass_control_v1_ClientMessage client_msg;
typedef tinkerglass_control_v1_ServerMessage server_msg;
typedef tinkerglass_control_v1_Response response;

static const char *const g_func[NIF] = { TG_USB_FUNCTIONS_CONTROL0, TG_USB_FUNCTIONS_CONTROL1 };
static char g_version_dir[TGC_PATH_MAX];  /* the session's; "" with --socket: what `current` names */
static int g_adb;                         /* --socket: a host's server over ADB */
static volatile sig_atomic_t g_term;
static pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_launch_mu = PTHREAD_MUTEX_INITIALIZER;

typedef struct iface {
    int n;
    char name[16];                       /* for the log: "control 0", "control 1", "adb" */
    int out, in;                         /* ep1 (we read), ep2 (we write; under wmu) */
    int fifo;                            /* a stream, not an endpoint (--socket, host tests): EOF ends */
    int refused;                         /* its Hello had another protocol: nothing is served */
    atomic_int greeted;                  /* a client said Hello on this opening of the endpoints */
    pthread_mutex_t wmu;                 /* one writer at a time: answers and events */
    atomic_uint topics;                  /* the subscription: 1 << Topic */
    char after[4][TGC_PATH_MAX];         /* a tgd command to start once the answer is out (argv[0] is the binary) */
    int after_n;
    pthread_t thread, ev_thread;
    atomic_int done, ev_done;
    /* interactive PTY shell (at most one per interface; protected by pty_mu) */
    pthread_mutex_t pty_mu;
    int pty_fd;                          /* master fd, or -1 */
    pid_t pty_pid;                       /* child process group leader, or 0 */
    uint32_t pty_session;                /* monotonic id of the current/last PTY */
    int pty_has_thr;
    pthread_t pty_thr;
    int pty_rfd;                         /* snapshot for pty_reader */
    pid_t pty_rpid;
    uint32_t pty_rsid;
} iface;
static iface g_if[NIF];

static void lg(char level, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void lg(char level, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    pthread_mutex_lock(&g_log_mu);
    tgc_vlog(level, "link", fmt, ap);
    pthread_mutex_unlock(&g_log_mu);
    va_end(ap);
}

static void on_term(int sig) { (void)sig; g_term = 1; }
static void on_wake(int sig) { (void)sig; }

static void set_msg(response *r, int code, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
static void set_msg(response *r, int code, const char *fmt, ...) {
    r->code = (tinkerglass_control_v1_Code)code;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(r->message, sizeof r->message, fmt, ap);
    va_end(ap);
}

/* ---- apps: the menu file, processes, ready markers -------------------------------------- */

typedef struct entry {
    char id[64], mod[64], label[48];
    char run[TGC_PATH_MAX];              /* the program's real path */
} entry;

/* The version's directory: the session's, or with --socket the one `current` names now (an install may
 * change it while a host is connected). 0, or -1 when nothing is installed. */
static int version_dir(char *out, size_t n) {
    if (g_version_dir[0]) { snprintf(out, n, "%s", g_version_dir); return 0; }
    char cur[128];
    if (tgd_current_dir(cur, sizeof cur) < 0 || !cur[0]) return -1;
    tgc_join(out, n, TG_PATH_VENDOR_ROOT, cur);
    return 0;
}

/* App entries of the running version's menu file (the format core.menu reads:
 * <id>\t<priority>\t<label>\t<subtitle>\t<icon>\t<run>\t<args>). */
static int load_entries(entry *e, int max) {
    char path[TGC_PATH_MAX], dir[TGC_PATH_MAX];
    if (version_dir(dir, sizeof dir) < 0) return 0;
    snprintf(path, sizeof path, "%s/%s", dir, TG_FILE_MENU);
    FILE *f = fopen(path, "re");
    if (!f) return 0;
    char line[1024];
    int n = 0;
    while (n < max && fgets(line, sizeof line, f)) {
        line[strcspn(line, "\r\n")] = 0;
        char *field[7], *p = line;
        int nf = 0;
        while (nf < 7 && (field[nf] = strsep(&p, "\t"))) nf++;
        if (nf < 7 || !field[0][0] || !field[5][0] || strstr(field[5], "..")) continue;
        entry *x = &e[n++];
        snprintf(x->id, sizeof x->id, "%s", field[0]);
        snprintf(x->mod, sizeof x->mod, "%s", field[0]);
        char *dot = strrchr(x->mod, '.');          /* mod id: the entry id before its last '.' */
        if (dot) *dot = 0;
        snprintf(x->label, sizeof x->label, "%s", field[2]);
        snprintf(x->run, sizeof x->run, "%s/%s", dir, field[5]);
    }
    fclose(f);
    return n;
}

static const entry *find_entry(const entry *e, int n, const char *name) {
    for (int i = 0; i < n; i++) if (!strcmp(e[i].id, name)) return &e[i];
    for (int i = 0; i < n; i++) if (!strcmp(e[i].mod, name)) return &e[i];
    return NULL;
}

/* Is pid running the program `run`? (/proc/<pid>/exe, as tgd's stop_apps; a zombie has none) */
static int runs(pid_t pid, const char *run) {
    if (pid <= 0) return 0;
    char p[64], exe[TGC_PATH_MAX];
    snprintf(p, sizeof p, "/proc/%d/exe", (int)pid);
    ssize_t k = readlink(p, exe, sizeof exe - 1);
    if (k <= 0) return 0;
    exe[k] = 0;
    return !strcmp(exe, run);
}

/* The parent of pid (field 4 of /proc/<pid>/stat, after the command that may hold spaces and parentheses); 0 if unknown. */
static pid_t parent_of(pid_t pid) {
    char p[64], b[512];
    snprintf(p, sizeof p, "/proc/%d/stat", (int)pid);
    FILE *f = fopen(p, "re");
    size_t n = f ? fread(b, 1, sizeof b - 1, f) : 0;
    if (f) fclose(f);
    b[n] = 0;
    const char *rp = strrchr(b, ')');
    int ppid = 0;
    return rp && sscanf(rp + 1, " %*c %d", &ppid) == 1 ? (pid_t)ppid : 0;
}

/* A process running `run`, other than `skip`; 0 if none. A process whose parent runs the same program is one of its
 * workers (Screen Cast's network sessions), not the app a launch started or replaced. */
static pid_t find_pid(const char *run, pid_t skip) {
    DIR *d = opendir("/proc");
    if (!d) return 0;
    pid_t found = 0;
    struct dirent *de;
    while (!found && (de = readdir(d))) {
        if (de->d_name[0] < '1' || de->d_name[0] > '9') continue;
        pid_t pid = (pid_t)atoi(de->d_name);
        if (pid != skip && runs(pid, run) && !runs(parent_of(pid), run)) found = pid;
    }
    closedir(d);
    return found;
}

/* The pid in run/<mod>/ready (an app writes it once it serves its clients), 0 if none. */
static pid_t ready_pid(const char *mod) {
    char dir[TGC_PATH_MAX], p[TGC_PATH_MAX], b[32];
    tgc_join(dir, sizeof dir, TG_PATH_RUN, mod);
    snprintf(p, sizeof p, "%s/%s", dir, TG_FILE_APP_READY);
    if (tgc_read(p, b, sizeof b) <= 0) return 0;
    return (pid_t)atoi(b);
}

/* ---- requests ------------------------------------------------------------------------------ */

static int valid_arg(const char *a) {
    if (!*a) return 0;
    for (const unsigned char *c = (const unsigned char *)a; *c; c++)
        if (*c <= ' ' || *c == 0x7f) return 0;
    return 1;
}

static void do_launch(const tinkerglass_control_v1_Launch *l, response *r) {
    if (!tgc_valid_token(l->entry, sizeof l->entry - 1)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Launch needs an entry id");
        return;
    }
    if (l->args_count > MAX_ARGS_TOTAL) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "at most %d arguments", MAX_ARGS_TOTAL);
        return;
    }
    char args[900];
    int alen = 0;
    args[0] = 0;
    for (pb_size_t i = 0; i < l->args_count; i++) {
        if (!valid_arg(l->args[i])) {
            set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "argument %u is empty or has whitespace", (unsigned)i + 1);
            return;
        }
        alen += snprintf(args + alen, sizeof args - (size_t)alen, " %s", l->args[i]);
    }

    pthread_mutex_lock(&g_launch_mu);
    static entry e[MAX_ENTRIES];         /* only under g_launch_mu */
    int n = load_entries(e, MAX_ENTRIES);
    const entry *x = find_entry(e, n, l->entry);
    char vdir[TGC_PATH_MAX];
    if (!x) {
        if (version_dir(vdir, sizeof vdir) < 0)
            set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "tinkerglass is not installed");
        else
            set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED,
                    "no app \"%s\" in the installed tinkerglass version (is its mod installed?)", l->entry);
        goto out;
    }
    char line[1000];
    int len = snprintf(line, sizeof line, "%s%s\n", x->id, args);
    if (len >= 511) {                    /* core.menu reads one line of up to 511 bytes */
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "the arguments are too long");
        goto out;
    }
    pid_t old = find_pid(x->run, 0);
    if (old && !l->replace) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_ALREADY_RUNNING, "%s is already running (pid %d)", x->id, (int)old);
        r->which_body = tinkerglass_control_v1_Response_launch_tag;
        r->body.launch.pid = (uint32_t)old;
        r->body.launch.ready = ready_pid(x->mod) == old;
        goto out;
    }

    char prefix[TGC_PATH_MAX], req[TG_REQUEST_PATH];
    tgc_join(prefix, sizeof prefix, TG_PATH_RUN, TG_FILE_LAUNCH);
    if (tg_request_put(prefix, "link", line, (size_t)len, req, sizeof req) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "cannot write the launch request (%s): is the modded UI running?",
                strerror(errno));
        goto out;
    }
    lg('I', "launch %s%s (%u argument%s)%s", x->id, old ? " over a running one" : "", (unsigned)l->args_count,
       l->args_count == 1 ? "" : "s", l->ready_timeout_ms ? ", waiting for ready" : "");
    int64_t t0 = tgc_mono_ms();
    while (tgc_exists(req) && tgc_mono_ms() - t0 < TG_LIMIT_LINK_LAUNCH_TAKE_MS && !g_term) tgc_sleep_ms(25);
    if (unlink(req) == 0) {             /* still ours, untaken: withdrawn */
        set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI,
                "the goggles' menu did not take the request: is the modded UI running (start the mods)?");
        goto out;
    }

    uint32_t wait = l->ready_timeout_ms > TG_LIMIT_LINK_READY_MAX_MS ? TG_LIMIT_LINK_READY_MAX_MS : l->ready_timeout_ms;
    int64_t deadline = tgc_mono_ms() + (wait ? wait : 3000);
    pid_t seen = 0;
    for (;;) {
        pid_t skip = runs(old, x->run) ? old : 0;   /* the old one, while it is still taking its leave */
        pid_t p = find_pid(x->run, skip);
        if (p) seen = p;
        pid_t rp = ready_pid(x->mod);
        if (rp > 0 && rp != old && runs(rp, x->run)) {
            r->which_body = tinkerglass_control_v1_Response_launch_tag;
            r->body.launch.pid = (uint32_t)rp;
            r->body.launch.ready = true;
            lg('I', "%s ready (pid %d) after %lld ms", x->id, (int)rp, (long long)(tgc_mono_ms() - t0));
            goto out;
        }
        if (!wait && p) {
            r->which_body = tinkerglass_control_v1_Response_launch_tag;
            r->body.launch.pid = (uint32_t)p;
            goto out;
        }
        if (seen && !p && !runs(seen, x->run)) {
            set_msg(r, tinkerglass_control_v1_Code_CODE_FAILED, "%s exited during its start (its log is in run/%s/)",
                    x->id, x->mod);
            lg('W', "%s", r->message);
            goto out;
        }
        if (tgc_mono_ms() >= deadline || g_term) break;
        tgc_sleep_ms(25);
    }
    if (seen) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_TIMEOUT, "%s started (pid %d) but was not ready after %u ms",
                x->id, (int)seen, (unsigned)wait);
        r->which_body = tinkerglass_control_v1_Response_launch_tag;
        r->body.launch.pid = (uint32_t)seen;
    } else {
        set_msg(r, tinkerglass_control_v1_Code_CODE_FAILED, "%s did not start", x->id);
    }
    lg('W', "%s", r->message);
out:
    pthread_mutex_unlock(&g_launch_mu);
}

static void do_status(response *r) {
    r->which_body = tinkerglass_control_v1_Response_status_tag;
    tinkerglass_control_v1_Status *s = &r->body.status;
    snprintf(s->version, sizeof s->version, "%s", TG_BUILD_VERSION);
    s->now_ms = tgc_now_ms();
    tgd_status_fill(&s->tgd_status);     /* the same as `tgd status` (tgd's state.c) */
    s->has_tgd_status = true;
    /* this program is the host's, not the installed version's: tgd's build is the installed one */
    if (g_adb) snprintf(s->tgd_status.tgd, sizeof s->tgd_status.tgd, "%s", s->tgd_status.version);
    pthread_mutex_lock(&g_launch_mu);
    static entry e[MAX_ENTRIES];         /* only under g_launch_mu */
    int n = load_entries(e, MAX_ENTRIES);
    for (int i = 0; i < n && s->apps_count < sizeof s->apps / sizeof s->apps[0]; i++) {
        tinkerglass_control_v1_App *a = &s->apps[s->apps_count++];
        snprintf(a->entry, sizeof a->entry, "%s", e[i].id);
        snprintf(a->label, sizeof a->label, "%s", e[i].label);
        pid_t pid = find_pid(e[i].run, 0);
        a->pid = (uint32_t)pid;
        a->ready = pid && ready_pid(e[i].mod) == pid;
    }
    pthread_mutex_unlock(&g_launch_mu);
}

/* ---- settings ------------------------------------------------------------------------------ */

/* A mod without settings: none in the installed version, or no version installed */
static void no_settings(response *r, const char *mod) {
    char dir[TGC_PATH_MAX];
    if (version_dir(dir, sizeof dir) < 0) set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "tinkerglass is not installed");
    else set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "%s has no settings in the installed version", mod);
}

static int fill_mod(tinkerglass_control_v1_ModConfig *mc, const char *mod) {
    static __thread tgc_cfg_field f[32];
    int n = tgc_cfg_fields(mod, f, 32);
    if (n <= 0) return n;
    snprintf(mc->mod, sizeof mc->mod, "%s", mod);
    for (int i = 0; i < n && mc->values_count < sizeof mc->values / sizeof mc->values[0]; i++) {
        tinkerglass_control_v1_Setting *s = &mc->values[mc->values_count++];
        snprintf(s->key, sizeof s->key, "%s", f[i].key);
        if (tgc_cfg_get(mod, f[i].key, s->value, sizeof s->value) < 0) s->value[0] = 0;
    }
    return n;
}

static void do_get_config(const tinkerglass_control_v1_GetConfig *q, response *r) {
    r->which_body = tinkerglass_control_v1_Response_config_tag;
    tinkerglass_control_v1_Config *c = &r->body.config;
    if (q->mod[0]) {
        if (fill_mod(&c->mods[0], q->mod) <= 0) {
            r->which_body = 0;
            no_settings(r, q->mod);
            return;
        }
        c->mods_count = 1;
        return;
    }
    char mods[2048];
    tgc_cfg_mods(mods, sizeof mods);
    char *save = NULL;
    for (char *m = strtok_r(mods, "\n", &save); m; m = strtok_r(NULL, "\n", &save)) {
        if (c->mods_count >= sizeof c->mods / sizeof c->mods[0]) break;
        if (fill_mod(&c->mods[c->mods_count], m) > 0) c->mods_count++;
    }
}

/* option i of "a|b|c" (or a field of "min|max|step|unit") into out; 0 if there is none */
static int nth(const char *s, int i, char *out, size_t n) {
    for (int k = 0; k < i; k++) {
        s = strchr(s, '|');
        if (!s) return 0;
        s++;
    }
    size_t l = strcspn(s, "|");
    if (l >= n) l = n - 1;
    memcpy(out, s, l);
    out[l] = 0;
    return 1;
}

static void do_get_schema(const tinkerglass_control_v1_GetSchema *q, response *r) {
    static __thread tgc_cfg_field f[16];
    int n = tgc_valid_token(q->mod, sizeof q->mod - 1) ? tgc_cfg_fields(q->mod, f, 16) : -1;
    if (n <= 0) {
        no_settings(r, q->mod);
        return;
    }
    r->which_body = tinkerglass_control_v1_Response_schema_tag;
    tinkerglass_control_v1_ModSchema *m = &r->body.schema;
    snprintf(m->mod, sizeof m->mod, "%s", q->mod);
    if (!tgc_cfg_mod_name(q->mod, m->name, sizeof m->name)) snprintf(m->name, sizeof m->name, "%s", q->mod);
    for (int i = 0; i < n && m->fields_count < sizeof m->fields / sizeof m->fields[0]; i++) {
        tinkerglass_control_v1_Field *x = &m->fields[m->fields_count++];
        snprintf(x->key, sizeof x->key, "%s", f[i].key);
        snprintf(x->type, sizeof x->type, "%s", f[i].type);
        snprintf(x->label, sizeof x->label, "%s", f[i].label);
        snprintf(x->default_value, sizeof x->default_value, "%s", f[i].def);
        x->live = f[i].live;
        char v[64];
        if (!strcmp(f[i].type, "enum")) {
            for (int k = 0; x->options_count < sizeof x->options / sizeof x->options[0] && nth(f[i].opts, k, v, sizeof v); k++)
                snprintf(x->options[x->options_count++], sizeof x->options[0], "%s", v);
        } else if (!strcmp(f[i].type, "int")) {
            if (nth(f[i].opts, 0, v, sizeof v)) x->min = atoi(v);
            if (nth(f[i].opts, 1, v, sizeof v)) x->max = atoi(v);
            if (nth(f[i].opts, 2, v, sizeof v)) x->step = atoi(v);
            if (nth(f[i].opts, 3, v, sizeof v)) snprintf(x->unit, sizeof x->unit, "%s", v);
        }
    }
}

/* The session reloads its UI (run/reload.req); -1 with ESRCH when none runs (--socket). */
static int request_reload(void) {
    char p[TGC_PATH_MAX];
    if (!tgc_session_running()) { errno = ESRCH; return -1; }
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_RELOAD_REQ);
    return tgc_write_str(p, "link\n");
}

static void do_set_config(const tinkerglass_control_v1_SetConfig *q, response *r) {
    if (!tgc_valid_token(q->mod, sizeof q->mod - 1) || !q->values_count) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "SetConfig needs a mod and at least one setting");
        return;
    }
    const char *keys[32], *vals[32];
    pb_size_t n = q->values_count > 32 ? 32 : q->values_count;
    for (pb_size_t i = 0; i < n; i++) { keys[i] = q->values[i].key; vals[i] = q->values[i].value; }
    int reload = 0;
    char bad[TGC_CFG_KEY];
    if (tgc_cfg_set(q->mod, (int)n, keys, vals, &reload, bad, sizeof bad) < 0) {
        if (bad[0]) set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "%s has no setting \"%s\"", q->mod, bad);
        else set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot save the settings of %s: %s", q->mod, strerror(errno));
        return;
    }
    r->which_body = tinkerglass_control_v1_Response_config_set_tag;
    tinkerglass_control_v1_ConfigSet *cs = &r->body.config_set;
    for (pb_size_t i = 0; i < n; i++) {
        tinkerglass_control_v1_Setting *s = &cs->values[cs->values_count++];
        snprintf(s->key, sizeof s->key, "%s", keys[i]);
        if (tgc_cfg_get(q->mod, keys[i], s->value, sizeof s->value) < 0) s->value[0] = 0;
    }
    cs->reload_needed = reload;
    if (reload && q->apply) cs->reloading = request_reload() == 0;
    lg('I', "settings of %s changed (%u key%s)%s", q->mod, (unsigned)n, n == 1 ? "" : "s",
       cs->reloading ? ", reloading the UI" : reload ? ", a UI reload is needed" : "");
}

static void do_reload(response *r) {
    if (request_reload() < 0) {
        if (errno == ESRCH) set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "no session runs: start the mods");
        else set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot request the reload: %s", strerror(errno));
        return;
    }
    lg('I', "UI reload requested");
}

/* The session does it (tgc_power_request), as for `tgd power`: it stops this link on the way, after
 * this answer is out. */
static void do_power(const tinkerglass_control_v1_Power *q, response *r) {
    int off = q->action == tinkerglass_control_v1_PowerAction_POWER_ACTION_OFF;
    if (!off && q->action != tinkerglass_control_v1_PowerAction_POWER_ACTION_REBOOT) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Power needs an action: reboot or off");
        return;
    }
    if (tgc_power_request(off) < 0) {
        if (errno == ESRCH)
            set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI,
                    "no session runs: the session %s the goggles, so the mods have to be running",
                    off ? "switches off" : "reboots");
        else
            set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot ask the session: %s", strerror(errno));
        return;
    }
    lg('I', "%s requested", off ? "power-off" : "reboot");
}

/* ---- files --------------------------------------------------------------------------------- */

#define FILE_CHUNK 12288

static int below(const char *path, const char *dir) {
    size_t l = strlen(dir);
    return !strncmp(path, dir, l) && (path[l] == '/' || !path[l]);
}

/* an absolute path without empty, "." or ".." parts: "//system/x" is /system/x to the kernel,
 * but not to below() */
static int clean_path(const char *p) {
    if (p[0] != '/') return 0;
    if (!p[1]) return 1;
    for (const char *s = p + 1;;) {
        size_t l = strcspn(s, "/");
        if (!l || (l == 1 && s[0] == '.') || (l == 2 && s[0] == '.' && s[1] == '.')) return 0;
        if (!s[l]) return 1;
        s += l + 1;
    }
}

static void do_read_file(const tinkerglass_control_v1_ReadFile *q, response *r) {
    if (!clean_path(q->path)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "ReadFile needs an absolute path without empty, . or .. parts");
        return;
    }
    char real[TGC_PATH_MAX];
    if (below(q->path, "/proc")) snprintf(real, sizeof real, "%s", q->path);   /* host tests: the real one */
    else tgc_path(real, sizeof real, q->path);
    r->which_body = tinkerglass_control_v1_Response_file_tag;
    tinkerglass_control_v1_FileData *d = &r->body.file;
    int fd = open(real, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        if (errno == ENOENT) return;             /* exists = false */
        r->which_body = 0;
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot read %s: %s", q->path, strerror(errno));
        return;
    }
    struct stat st;
    fstat(fd, &st);
    d->exists = true;
    /* /proc and /sys files report size 0: read them from the start, as far as one piece goes */
    long long size = S_ISREG(st.st_mode) ? (long long)st.st_size : 0;
    long long off = q->offset < 0 ? size + q->offset : q->offset;
    if (off < 0) off = 0;
    uint32_t want = q->length && q->length < FILE_CHUNK ? q->length : FILE_CHUNK;
    ssize_t got = pread(fd, d->data.bytes, want, (off_t)off);
    close(fd);
    if (got < 0) {
        r->which_body = 0;
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot read %s: %s", q->path, strerror(errno));
        return;
    }
    d->data.size = (pb_size_t)got;
    d->offset = (uint64_t)off;
    d->size = (uint64_t)(size ? size : off + got);
}

static void do_write_file(const tinkerglass_control_v1_WriteFile *q, response *r) {
    if (!clean_path(q->path) || q->path[1] == 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "WriteFile needs an absolute path without empty, . or .. parts");
        return;
    }
    if (below(q->path, "/system") || below(q->path, "/vendor")) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_DENIED,
                "%s is below /system or /vendor: those change only through an install", q->path);
        return;
    }
    char real[TGC_PATH_MAX], part[TGC_PATH_MAX + 8], dir[TGC_PATH_MAX];
    tgc_path(real, sizeof real, q->path);
    if (q->remove) {
        if (unlink(real) < 0 && errno != ENOENT) {
            set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot delete %s: %s", q->path, strerror(errno));
            return;
        }
        r->which_body = tinkerglass_control_v1_Response_written_tag;
        lg('I', "deleted %s", q->path);
        return;
    }
    snprintf(part, sizeof part, "%s.part", real);
    snprintf(dir, sizeof dir, "%s", real);
    char *slash = strrchr(dir, '/');
    if (slash && slash != dir) { slash[1] = 0; tgc_mkdirs(dir, 0755); }
    int fd = open(part, O_WRONLY | O_CREAT | O_CLOEXEC | (q->offset == 0 ? O_TRUNC : 0), 0644);
    if (fd < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot write %s: %s", q->path, strerror(errno));
        return;
    }
    struct stat st;
    fstat(fd, &st);
    if ((uint64_t)st.st_size != q->offset) {
        close(fd);
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "%s: the next piece starts at %lld, not %llu (start again at 0)",
                q->path, (long long)st.st_size, (unsigned long long)q->offset);
        return;
    }
    if (q->data.size && pwrite(fd, q->data.bytes, q->data.size, (off_t)q->offset) != (ssize_t)q->data.size) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot write %s: %s", q->path, strerror(errno));
        close(fd);
        return;
    }
    fchmod(fd, 0644);
    int rc = q->last ? fsync(fd) : 0;
    close(fd);
    uint64_t size = q->offset + q->data.size;
    if (q->last && (rc < 0 || rename(part, real) < 0)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot complete %s: %s", q->path, strerror(errno));
        unlink(part);
        return;
    }
    if (q->last && !below(q->path, TG_PATH_TMP)) lg('I', "wrote %s (%llu bytes)", q->path, (unsigned long long)size);
    r->which_body = tinkerglass_control_v1_Response_written_tag;
    r->body.written.size = size;
}

/* The mounted block devices (statvfs of each mount point) */
static void do_disk_usage(response *r) {
    r->which_body = tinkerglass_control_v1_Response_disk_usage_tag;
    tinkerglass_control_v1_DiskUsage *du = &r->body.disk_usage;
    FILE *f = fopen("/proc/mounts", "re");
    if (!f) return;
    char line[512];
    while (fgets(line, sizeof line, f) && du->mounts_count < sizeof du->mounts / sizeof du->mounts[0]) {
        char dev[256], mnt[256];
        if (sscanf(line, "%255s %255s", dev, mnt) != 2 || strncmp(dev, "/dev/", 5)) continue;
        struct statvfs v;
        if (statvfs(mnt, &v) < 0 || !v.f_blocks) continue;
        unsigned long long fr = v.f_frsize ? v.f_frsize : v.f_bsize;
        unsigned long long total = v.f_blocks * fr / 1024, avail = v.f_bavail * fr / 1024,
                           used = (v.f_blocks - v.f_bfree) * fr / 1024;
        tinkerglass_control_v1_Mount *m = &du->mounts[du->mounts_count++];
        snprintf(m->device, sizeof m->device, "%s", dev);
        snprintf(m->path, sizeof m->path, "%s", mnt);
        m->total_kb = total;
        m->used_kb = used;
        m->avail_kb = avail;
    }
    fclose(f);
}


/* ---- changes: tgd does them --------------------------------------------------------------- */

typedef struct ctx { iface *f; uint32_t id; } ctx;

static void send_event(iface *f, const tinkerglass_control_v1_Event *ev);

static void progress(const ctx *c, const char *step, int writing) {
    static __thread tinkerglass_control_v1_Event ev;
    memset(&ev, 0, sizeof ev);
    ev.which_body = tinkerglass_control_v1_Event_progress_tag;
    ev.body.progress.request = c->id;
    ev.body.progress.writing = writing;
    snprintf(ev.body.progress.step, sizeof ev.body.progress.step, "%s", step);
    send_event(c->f, &ev);
}

/* The installed version's tgd (`current`); -1 when nothing is installed. */
static int installed_tgd(char *out, size_t n) {
    char cur[128], dir[TGC_PATH_MAX];
    if (tgd_current_dir(cur, sizeof cur) < 0 || !cur[0]) return -1;
    tgc_join(dir, sizeof dir, TG_PATH_VENDOR_ROOT, cur);   /* mapped (host builds: under $TG_ROOT) */
    snprintf(out, n, "%s/%s", dir, TG_FILE_TGD);
    return access(out, X_OK) == 0 ? 0 : -1;
}

/* The child's side of running tgd: its own session (an ADB connection that ends, the USB link
 * that dies with a stopping session, must not take a commit with them: no SIGHUP, and a broken
 * pipe is an error to it, not a signal), signals as a fresh program has them, and the stock UI's
 * domain for what has to run there (a start, the USB switch: init lets only that domain set its
 * properties) as `runcon` would. */
static void child_exec(char *const argv[], int domain) {
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    signal(SIGPIPE, SIG_IGN);
    setsid();
#ifndef TG_HOST
    if (domain) {
        int fd = open("/proc/self/attr/exec", O_WRONLY | O_CLOEXEC);
        if (fd < 0 || write(fd, TG_INIT_SESSION_DOMAIN, strlen(TG_INIT_SESSION_DOMAIN)) < 0) {
            dprintf(1, "cannot enter %s: %s\n", TG_INIT_SESSION_DOMAIN, strerror(errno));
            _exit(1);
        }
        close(fd);
    }
#else
    (void)domain;
#endif
    execv(argv[0], argv);
    dprintf(1, "cannot run %s: %s\n", argv[0], strerror(errno));
    _exit(127);
}

/* Run tgd with argv (argv[0] its path) and wait: its stdout's last line becomes the answer's
 * message, each line on its stderr (its log while it works) a Progress event, the first one saying
 * what runs and whether it writes /vendor or the boot trigger. Returns tgd's exit code, -1 when it
 * could not run or was killed. */
static int run_tgd(const ctx *c, response *r, char *const argv[], int domain, int writing) {
    char what[160] = "tgd";
    for (int i = 1; argv[i] && strlen(what) + strlen(argv[i]) + 2 < sizeof what; i++) { strcat(what, " "); strcat(what, argv[i]); }
    progress(c, what, writing);
    int out[2], err[2];
    if (pipe2(out, O_CLOEXEC) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "%s: %s", what, strerror(errno)); return -1; }
    if (pipe2(err, O_CLOEXEC) < 0) { close(out[0]); close(out[1]); set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "%s: %s", what, strerror(errno)); return -1; }
    pid_t pid = fork();
    if (pid == 0) {
        int nul = open("/dev/null", O_RDONLY);
        if (nul >= 0) dup2(nul, 0);
        dup2(out[1], 1);
        dup2(err[1], 2);
        child_exec(argv, domain);
    }
    close(out[1]);
    close(err[1]);
    if (pid < 0) { close(out[0]); close(err[0]); set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "%s: %s", what, strerror(errno)); return -1; }
    char ob[2048] = "", eb[1024];
    size_t ol = 0, el = 0;
    struct pollfd pf[2] = { { .fd = out[0], .events = POLLIN }, { .fd = err[0], .events = POLLIN } };
    while (pf[0].fd >= 0 || pf[1].fd >= 0) {
        if (poll(pf, 2, -1) < 0) { if (errno == EINTR) continue; break; }
        if (pf[0].fd >= 0 && pf[0].revents) {
            if (ol >= sizeof ob - 1) {          /* keep the end: the last line is the answer */
                memmove(ob, ob + sizeof ob / 2, ol - sizeof ob / 2);
                ol -= sizeof ob / 2;
            }
            ssize_t k = read(out[0], ob + ol, sizeof ob - 1 - ol);
            if (k > 0) ol += (size_t)k; else if (k == 0 || errno != EINTR) { close(out[0]); pf[0].fd = -1; }
        }
        if (pf[1].fd >= 0 && pf[1].revents) {
            ssize_t k = read(err[0], eb + el, sizeof eb - 1 - el);
            if (k > 0) el += (size_t)k; else if (k == 0 || errno != EINTR) { close(err[0]); pf[1].fd = -1; }
            eb[el] = 0;
            char *nl;
            while ((nl = strchr(eb, '\n')) || (el == sizeof eb - 1)) {
                if (nl) *nl = 0;
                if (eb[0]) progress(c, eb, writing);
                size_t used = nl ? (size_t)(nl - eb) + 1 : el;
                memmove(eb, eb + used, el - used + 1);
                el -= used;
            }
        }
    }
    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    ob[ol] = 0;
    while (ol && (ob[ol - 1] == '\n' || ob[ol - 1] == '\r')) ob[--ol] = 0;
    char *last = strrchr(ob, '\n');
    snprintf(r->message, sizeof r->message, "%s", last ? last + 1 : ob);
    if (g_adb) tgc_legacy_data();        /* a commit may have moved 0.3.0's data tree over */
    int code = WIFEXITED(st) ? WEXITSTATUS(st) : -1;
    if (code != 0) {
        r->code = tinkerglass_control_v1_Code_CODE_FAILED;
        if (!r->message[0]) snprintf(r->message, sizeof r->message, "%s failed (%s %d)", what,
                                     WIFEXITED(st) ? "exit" : "signal", WIFEXITED(st) ? code : WTERMSIG(st));
        lg('W', "%s: %s", what, r->message);
    } else {
        r->code = tinkerglass_control_v1_Code_CODE_OK;
    }
    return code;
}

/* A request that ends this server's session (the USB link dies with it): answered first
 * (CODE_ENDING), then tgd is started for it (serve() does that once the answer is out). */
static void after_answer(const ctx *c, response *r, const char *bin, const char *a1, const char *a2, const char *what) {
    iface *f = c->f;
    snprintf(f->after[0], sizeof f->after[0], "%s", bin);
    snprintf(f->after[1], sizeof f->after[1], "%s", a1);
    snprintf(f->after[2], sizeof f->after[2], "%s", a2 ? a2 : "");
    f->after_n = a2 ? 3 : 2;
    set_msg(r, tinkerglass_control_v1_Code_CODE_ENDING, "%s: this link closes with the session", what);
}

static void run_after(iface *f) {
    if (!f->after_n) return;
    char *argv[5] = { f->after[0], f->after[1], f->after_n > 2 ? f->after[2] : NULL, NULL, NULL };
    f->after_n = 0;
    lg('I', "%s: %s %s%s%s", f->name, strrchr(argv[0], '/') + 1, argv[1], argv[2] ? " " : "", argv[2] ? argv[2] : "");
    pid_t pid = fork();
    if (pid == 0) {
        int nul = open("/dev/null", O_RDWR);
        if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); }
        child_exec(argv, 0);
    }
}

static int need_tgd(response *r, char *bin, size_t n) {
    if (installed_tgd(bin, n) == 0) return 0;
    set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "tinkerglass is not installed");
    return -1;
}

static void do_start(const ctx *c, response *r) {
    char bin[TGC_PATH_MAX];
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    if (tgc_session_running()) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_ALREADY_RUNNING, "the mods are running already");
        return;
    }
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_DISABLED);
    if (tgc_exists(p)) {   /* a detached start would say nothing */
        set_msg(r, tinkerglass_control_v1_Code_CODE_FAILED, "the kill switch is on: no session starts (boot start on or off lifts it)");
        return;
    }
    char *argv[] = { bin, "start", "--detach", NULL };
    run_tgd(c, r, argv, 1, 0);
}

static void do_stop(const ctx *c, response *r) {
    char bin[TGC_PATH_MAX];
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    if (!g_adb) { after_answer(c, r, bin, "stop", NULL, "stopping"); return; }
    char *argv[] = { bin, "stop", NULL };
    run_tgd(c, r, argv, 0, 0);
}

static int tgd1(const ctx *c, response *r, const char *bin, const char *a1, const char *a2, int writing) {
    char *argv[] = { (char *)bin, (char *)a1, (char *)a2, NULL };
    return run_tgd(c, r, argv, 0, writing);
}

/* tgd arm, disarm and safe on|off in the order that never opens a gap: "off" disarms before the
 * kill switch goes; "on" lifts it right before arming (arm refuses while it is on) and puts it back
 * when arming fails; "never" sets it, then stops the session. */
static void do_boot(const ctx *c, const tinkerglass_control_v1_SetBoot *q, response *r) {
    char bin[TGC_PATH_MAX], p[TGC_PATH_MAX];
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_DISABLED);
    int never = tgc_exists(p);
    switch (q->mode) {
    case tinkerglass_control_v1_BootMode_BOOT_MODE_NEVER:
        if (tgd1(c, r, bin, "safe", "on", 1) != 0 || !tgc_session_running()) return;
        if (!g_adb) { after_answer(c, r, bin, "stop", NULL, "kill switch on, stopping"); return; }
        tgd1(c, r, bin, "stop", NULL, 0);
        if (r->code == tinkerglass_control_v1_Code_CODE_OK) snprintf(r->message, sizeof r->message, "kill switch on; the mods stopped");
        return;
    case tinkerglass_control_v1_BootMode_BOOT_MODE_OFF:
        if (tgd1(c, r, bin, "disarm", NULL, 1) != 0) return;
        if (never) tgd1(c, r, bin, "safe", "off", 1);
        return;
    case tinkerglass_control_v1_BootMode_BOOT_MODE_ON:
        if (never && tgd1(c, r, bin, "safe", "off", 1) != 0) return;
        if (tgd1(c, r, bin, "arm", NULL, 1) != 0 && never) {
            response again;
            memset(&again, 0, sizeof again);
            tgd1(c, &again, bin, "safe", "on", 1);
        }
        return;
    default:
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "SetBoot needs a mode: on, off or never");
    }
}

/* A path below the temp folder, as a host names a stage: stage-<hex>, nothing else. */
static int stage_path(const char *stage, char *real, size_t n) {
    size_t l = strlen(TG_PATH_TMP);
    const char *name = stage + l + 1;
    if (!clean_path(stage) || strncmp(stage, TG_PATH_TMP, l) || stage[l] != '/' || strncmp(name, "stage-", 6) ||
        strchr(name, '/') || !tgc_valid_token(name, 64))
        return -1;
    tgc_path(real, n, stage);
    return tgc_is_dir(real) ? 0 : -1;
}

static void do_stage(response *r) {
    char tmp[TGC_PATH_MAX], real[TGC_PATH_MAX + 32];
    /* the first user after a boot empties the folder: before anything is written into it */
    if (tgc_tmp_dir(tmp, sizeof tmp) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "temp folder %s: %s", TG_PATH_TMP, strerror(errno));
        return;
    }
    unsigned char b[8];
    if (getentropy(b, sizeof b) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "no random name: %s", strerror(errno)); return; }
    char name[32] = "stage-";
    for (size_t i = 0; i < sizeof b; i++) snprintf(name + 6 + 2 * i, 3, "%02x", b[i]);
    snprintf(real, sizeof real, "%s/%s", tmp, name);
    if (mkdir(real, 0771) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot create %s: %s", name, strerror(errno)); return; }
    r->which_body = tinkerglass_control_v1_Response_stage_tag;
    snprintf(r->body.stage.path, sizeof r->body.stage.path, "%s/%s", TG_PATH_TMP, name);
}

/* The install receipt: "<ram|vendor> <id> <dir> <previous|->" (install.c) */
static int read_receipt(tinkerglass_control_v1_Committed *cm) {
    char p[TGC_PATH_MAX], line[256], mode[8], prev[96];
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_INSTALL_ID);
    if (tgc_read(p, line, sizeof line) <= 0 ||
        sscanf(line, "%7s %32s %95s %95s", mode, cm->install_id, cm->dir, prev) != 4) return -1;
    snprintf(cm->previous, sizeof cm->previous, "%s", strcmp(prev, "-") ? prev : "");
    return 0;
}

static void do_commit(const ctx *c, const tinkerglass_control_v1_Commit *q, response *r) {
    char real[TGC_PATH_MAX], bin[TGC_PATH_MAX + 16], cur[128] = "", before[256] = "", p[TGC_PATH_MAX];
    if (stage_path(q->stage, real, sizeof real) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Commit needs a stage from NewStage");
        return;
    }
    snprintf(bin, sizeof bin, "%s/files/%s", real, TG_FILE_TGD);
    if (chmod(bin, 0755) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "the stage has no %s", TG_FILE_TGD);
        tgc_rm_rf(real);
        return;
    }
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_INSTALL_ID);
    tgc_read(p, before, sizeof before);
    char *argv[] = { bin, "commit", (char *)q->stage, q->ram ? "--ram" : NULL, NULL };
    int rc = run_tgd(c, r, argv, 0, 1);
    char now[256] = "";
    tgc_join(p, sizeof p, TG_PATH_STATE, TG_FILE_INSTALL_ID);   /* again: the data tree may have moved */
    tgc_read(p, now, sizeof now);
    /* exit 0, or 3 (published, a later step failed): the receipt is this commit's */
    tinkerglass_control_v1_Committed *cm = &r->body.committed;
    if ((rc == 0 || rc == 3) && strcmp(now, before) && read_receipt(cm) == 0 && tgd_current_dir(cur, sizeof cur) == 0 &&
        !strcmp(cur, cm->dir)) {
        r->which_body = tinkerglass_control_v1_Response_committed_tag;
        tgc_path(p, sizeof p, TG_PATH_BOOT_RC);
        cm->boot_start = !q->ram && tgc_exists(p);
    } else if (rc == 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_FAILED, "the commit reported success but left no receipt for the current version");
    }
    if (tgc_is_dir(real)) tgc_rm_rf(real);   /* tgd removes it after a commit; not after a failed one */
}

static int token_ok(const char *s) { return tgc_valid_token(s, 95); }

static void do_settle(const ctx *c, const tinkerglass_control_v1_Settle *q, response *r) {
    char bin[TGC_PATH_MAX];
    if (!token_ok(q->dir) || !token_ok(q->install_id)) { set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Settle needs a dir and an install ID"); return; }
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    char *argv[] = { bin, "settle", (char *)q->dir, (char *)q->install_id, q->arm ? "arm" : "disarm", NULL };
    run_tgd(c, r, argv, 0, 1);
}

static void rolled(response *r, const char *before) {
    char cur[128] = "";
    tgd_current_dir(cur, sizeof cur);
    r->which_body = tinkerglass_control_v1_Response_rolled_tag;
    r->body.rolled.swapped = strcmp(cur, before) != 0;
    snprintf(r->body.rolled.current, sizeof r->body.rolled.current, "%s", cur);
}

static void do_revert(const ctx *c, const tinkerglass_control_v1_Revert *q, response *r) {
    char bin[TGC_PATH_MAX], cur[128] = "";
    if (!token_ok(q->dir) || !token_ok(q->install_id) || !token_ok(q->previous)) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "Revert needs a dir, an install ID and the previous version");
        return;
    }
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    if (!g_adb && tgc_session_running()) {
        /* three operands: run_after takes two; the session stops first, so this is done from ADB */
        set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "a revert stops the session this link belongs to: revert over ADB");
        return;
    }
    tgd_current_dir(cur, sizeof cur);
    char *argv[] = { bin, "revert", (char *)q->dir, (char *)q->install_id, (char *)q->previous, NULL };
    run_tgd(c, r, argv, 0, 1);
    rolled(r, cur);
}

static void do_rollback(const ctx *c, response *r) {
    char bin[TGC_PATH_MAX], cur[128] = "";
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    tgd_current_dir(cur, sizeof cur);
    tgd1(c, r, bin, "rollback", NULL, 1);
    rolled(r, cur);
}

/* Version dirs left on /vendor (busy ones an uninstall kept); with `tgd`, the first that has one. */
static int version_dirs(char *tgd, size_t n) {
    char root[TGC_PATH_MAX], p[TGC_PATH_MAX];
    tgc_path(root, sizeof root, TG_PATH_VENDOR_ROOT);
    DIR *d = opendir(root);
    if (!d) return 0;
    int count = 0;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (e->d_name[0] != 'v' || !tgc_valid_token(e->d_name, 95)) continue;
        snprintf(p, sizeof p, "%s/%s", root, e->d_name);
        if (!tgc_is_dir(p)) continue;
        count++;
        snprintf(p, sizeof p, "%s/%s/%s", root, e->d_name, TG_FILE_TGD);
        if (tgd && !tgd[0] && access(p, X_OK) == 0) snprintf(tgd, n, "%s", p);
    }
    closedir(d);
    return count;
}

/* Copies of a leftover's tgd that hosts up to 0.3.0 put there, and the `tinkerglass-dev` dir of
 * earlier dev tools. */
static void remove_local_tmp(void) {
    char dir[TGC_PATH_MAX], p[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, "/data/local/tmp");
    DIR *d = opendir(dir);
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d)))
        if (!strncmp(e->d_name, "tinkerglass-", 12)) { snprintf(p, sizeof p, "%s/%s", dir, e->d_name); tgc_rm_rf(p); }
    closedir(d);
}

static void do_uninstall(const ctx *c, const tinkerglass_control_v1_Uninstall *q, response *r) {
    char bin[TGC_PATH_MAX] = "", copy[TGC_PATH_MAX + 32] = "";
    const char *flag = q->purge ? "--purge" : NULL;
    if (installed_tgd(bin, sizeof bin) < 0) {
        bin[0] = 0;
        version_dirs(bin, sizeof bin);
        if (!bin[0]) {
            remove_local_tmp();
            set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_INSTALLED, "nothing installed");
            return;
        }
        /* a version an earlier uninstall kept because it was in use: its tgd, from a copy (a tgd
         * up to 0.3.0 deletes its own running binary, and the open inode keeps /vendor writable) */
        char tmp[TGC_PATH_MAX];
        if (tgc_tmp_dir(tmp, sizeof tmp) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "temp folder: %s", strerror(errno)); return; }
        snprintf(copy, sizeof copy, "%s/tgd-leftover.%d", tmp, (int)getpid());
        if (tgc_copy_file(bin, copy, 0755) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot copy %s: %s", bin, strerror(errno)); return; }
        lg('I', "uninstall with the tgd of %s, kept on /vendor by an earlier uninstall", bin);
        snprintf(bin, sizeof bin, "%s", copy);
    }
    if (!g_adb && tgc_session_running()) { after_answer(c, r, bin, "uninstall", flag, "uninstalling"); return; }
    int ram = tgd_is_ram();
    tgd1(c, r, bin, "uninstall", flag, 1);
    if (copy[0]) unlink(copy);
    remove_local_tmp();
    if (r->code != tinkerglass_control_v1_Code_CODE_OK) return;
    r->which_body = tinkerglass_control_v1_Response_uninstalled_tag;
    r->body.uninstalled.left = (uint32_t)version_dirs(NULL, 0);
    r->body.uninstalled.ram = ram;
}

static void do_leave_ram(const ctx *c, response *r) {
    char bin[TGC_PATH_MAX];
    if (need_tgd(r, bin, sizeof bin) < 0) return;
    if (!g_adb && tgd_is_ram() && tgc_session_running()) { after_answer(c, r, bin, "leave-ram", NULL, "ending the RAM try"); return; }
    tgd1(c, r, bin, "leave-ram", NULL, 0);
}

/* run/switch.req, taken by the running supervisor within its 200 ms tick. */
static void do_switch(response *r) {
    char p[TGC_PATH_MAX];
    if (!tgc_session_running()) { set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "no session runs"); return; }
    tgc_join(p, sizeof p, TG_PATH_RUN, TG_FILE_SWITCH_REQ);
    if (tgc_write_str(p, "switch\n") < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot ask the session: %s", strerror(errno)); return; }
    for (int t = 0; t < 2000 && tgc_exists(p); t += 50) tgc_sleep_ms(50);
    if (unlink(p) == 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_NO_UI, "the running session did not take the switch"); return; }
    lg('I', "the session switches to the installed version");
}

static void do_usb(const ctx *c, const tinkerglass_control_v1_Usb *q, response *r) {
    char bin[TGC_PATH_MAX];
    int was = usb_mode_active();
    if (q->action != tinkerglass_control_v1_UsbAction_USB_ACTION_UNSPECIFIED) {
        if (need_tgd(r, bin, sizeof bin) < 0) return;
        const char *a = q->action == tinkerglass_control_v1_UsbAction_USB_ACTION_ON ? "on"
                      : q->action == tinkerglass_control_v1_UsbAction_USB_ACTION_OFF ? "off" : "switch";
        char *argv[] = { bin, "usb", (char *)a, NULL };
        if (run_tgd(c, r, argv, !strcmp(a, "switch"), 0) != 0) return;
    }
    r->which_body = tinkerglass_control_v1_Response_usb_tag;
    tinkerglass_control_v1_UsbState *u = &r->body.usb;
    u->enabled = usb_mode_enabled();
    u->active = usb_mode_active();
    plat_prop_get("sys.usb.config", u->config, sizeof u->config);
    u->switching = q->action == tinkerglass_control_v1_UsbAction_USB_ACTION_SWITCH && !was;
}

static void do_journal(const tinkerglass_control_v1_Journal *q) {
    char t[sizeof q->text];
    snprintf(t, sizeof t, "%s", q->text);
    for (char *x = t; *x; x++) if (*x == '\n' || *x == '\r') *x = ' ';
    tgc_log('I', "journal", "%s", t);
}

static void do_legacy(response *r) {
    tgd_legacy l;
    tgd_legacy_detect(&l);
    r->which_body = tinkerglass_control_v1_Response_legacy_tag;
    r->body.legacy.present = l.present;
    r->body.legacy.running = l.running;
    r->body.legacy.leftovers = l.leftovers;
    snprintf(r->body.legacy.version, sizeof r->body.legacy.version, "%s", l.version);
}

static void do_remove_legacy(const ctx *c, const tinkerglass_control_v1_RemoveLegacy *q, response *r) {
    char real[TGC_PATH_MAX], bin[TGC_PATH_MAX + 16];
    if (stage_path(q->stage, real, sizeof real) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "RemoveLegacy needs a stage from NewStage"); return; }
    snprintf(bin, sizeof bin, "%s/files/%s", real, TG_FILE_TGD);
    if (chmod(bin, 0755) < 0) { set_msg(r, tinkerglass_control_v1_Code_CODE_INVALID, "the stage has no %s", TG_FILE_TGD); return; }
    tgd1(c, r, bin, "natartos", "remove", 1);
}

static int write_all(int fd, const uint8_t *b, size_t n);

/* ---- root shell (one-shot exec and interactive PTY) ---------------------------------------- */

static const char *shell_bin(void) {
    return access("/system/bin/sh", X_OK) == 0 ? "/system/bin/sh" : "/bin/sh";
}

static void reset_child_signals(void) {
    sigset_t empty;
    sigemptyset(&empty);
    pthread_sigmask(SIG_SETMASK, &empty, NULL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    signal(SIGHUP, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
}

static int wait_exit_code(int st) {
    if (WIFEXITED(st)) return WEXITSTATUS(st);
    if (WIFSIGNALED(st)) return 128 + WTERMSIG(st);
    return 1;
}

static void send_shell_data(iface *f, uint32_t id, const uint8_t *buf, size_t len, int exited, int exit_code) {
    static __thread tinkerglass_control_v1_Event ev;
    memset(&ev, 0, sizeof ev);
    ev.which_body = tinkerglass_control_v1_Event_shell_tag;
    ev.body.shell.id = id;
    if (len > sizeof ev.body.shell.data.bytes) len = sizeof ev.body.shell.data.bytes;
    if (len) memcpy(ev.body.shell.data.bytes, buf, len);
    ev.body.shell.data.size = (pb_size_t)len;
    ev.body.shell.exited = exited != 0;
    ev.body.shell.exit_code = exit_code;
    send_event(f, &ev);
}

static void do_shell_exec(const ctx *c, const tinkerglass_control_v1_ShellExec *q, response *r) {
    int p[2];
    if (pipe2(p, O_CLOEXEC) < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "pipe: %s", strerror(errno));
        return;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(p[0]); close(p[1]);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "fork: %s", strerror(errno));
        return;
    }
    if (pid == 0) {
        reset_child_signals();
        int dn = open("/dev/null", O_RDONLY);
        if (dn >= 0) { dup2(dn, STDIN_FILENO); if (dn > 2) close(dn); }
        dup2(p[1], STDOUT_FILENO);
        dup2(p[1], STDERR_FILENO);
        close(p[0]); close(p[1]);
        execl(shell_bin(), "sh", "-c", q->command, (char *)NULL);
        _exit(127);
    }
    close(p[1]);
    uint8_t buf[8192];
    for (;;) {
        ssize_t n = read(p[0], buf, sizeof buf);
        if (n < 0 && errno == EINTR && !g_term) continue;
        if (n <= 0) break;
        send_shell_data(c->f, c->id, buf, (size_t)n, 0, 0);
    }
    close(p[0]);
    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    r->which_body = tinkerglass_control_v1_Response_shell_exit_tag;
    r->body.shell_exit.exit_code = wait_exit_code(st);
}

static void *pty_reader(void *arg) {
    iface *f = arg;
    sigset_t s;
    sigfillset(&s);
    pthread_sigmask(SIG_BLOCK, &s, NULL);
    int fd = f->pty_rfd;
    pid_t pid = f->pty_rpid;
    uint32_t sid = f->pty_rsid;
    uint8_t buf[8192];
    while (!g_term) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, 200);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) {
            /* check whether the master was closed by pty_close */
            pthread_mutex_lock(&f->pty_mu);
            int alive = (f->pty_fd == fd);
            pthread_mutex_unlock(&f->pty_mu);
            if (!alive) break;
            continue;
        }
        if (pfd.revents & (POLLIN | POLLHUP)) {
            ssize_t n = read(fd, buf, sizeof buf);
            if (n > 0) {
                send_shell_data(f, sid, buf, (size_t)n, 0, 0);
                continue;
            }
            if (n < 0 && errno == EINTR) continue;
            break;
        }
        if (pfd.revents & (POLLERR | POLLNVAL)) break;
    }
    int st = 0, reaped = 0;
    for (int i = 0; i < 20; i++) {
        pid_t w = waitpid(pid, &st, WNOHANG);
        if (w == pid) { reaped = 1; break; }
        if (w < 0) { reaped = 1; break; }
        tgc_sleep_ms(25);
    }
    if (!reaped) {
        kill(-pid, SIGHUP);
        kill(-pid, SIGKILL);
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    }
    int notify = 0;
    pthread_mutex_lock(&f->pty_mu);
    if (f->pty_fd == fd) {
        close(fd);
        f->pty_fd = -1;
        f->pty_pid = 0;
        notify = 1;
    }
    pthread_mutex_unlock(&f->pty_mu);
    if (notify && !g_term) send_shell_data(f, sid, NULL, 0, 1, wait_exit_code(st));
    return NULL;
}

static void pty_close(iface *f) {
    int fd = -1, has = 0;
    pid_t pid = 0;
    pthread_t thr;
    pthread_mutex_lock(&f->pty_mu);
    fd = f->pty_fd;
    pid = f->pty_pid;
    has = f->pty_has_thr;
    thr = f->pty_thr;
    f->pty_fd = -1;
    f->pty_pid = 0;
    f->pty_has_thr = 0;
    pthread_mutex_unlock(&f->pty_mu);
    if (pid > 0) kill(-pid, SIGHUP);
    if (fd >= 0) close(fd);
    if (has) pthread_join(thr, NULL);
}

static void do_shell_open(iface *f, const tinkerglass_control_v1_ShellOpen *q, response *r) {
    pty_close(f);
    int master = open("/dev/ptmx", O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (master < 0) {
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "open /dev/ptmx: %s", strerror(errno));
        return;
    }
    char pts[64];
    if (grantpt(master) < 0 || unlockpt(master) < 0 || ptsname_r(master, pts, sizeof pts) != 0) {
        int e = errno;
        close(master);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "pty setup: %s", strerror(e));
        return;
    }
    struct winsize ws = {
        .ws_row = (unsigned short)(q->rows ? q->rows : 24),
        .ws_col = (unsigned short)(q->cols ? q->cols : 80),
    };
    ioctl(master, TIOCSWINSZ, &ws);
    pid_t pid = fork();
    if (pid < 0) {
        int e = errno;
        close(master);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "fork: %s", strerror(e));
        return;
    }
    if (pid == 0) {
        reset_child_signals();
        setsid();
        int slave = open(pts, O_RDWR);
        if (slave < 0) _exit(126);
        ioctl(slave, TIOCSCTTY, 0);
        ioctl(slave, TIOCSWINSZ, &ws);
        dup2(slave, STDIN_FILENO);
        dup2(slave, STDOUT_FILENO);
        dup2(slave, STDERR_FILENO);
        if (slave > 2) close(slave);
        close(master);
        setenv("TERM", q->term[0] ? q->term : "xterm-256color", 1);
        const char *sh = shell_bin();
        if (q->command[0]) execl(sh, "sh", "-c", q->command, (char *)NULL);
        else execl(sh, "sh", (char *)NULL);
        _exit(127);
    }
    pthread_mutex_lock(&f->pty_mu);
    uint32_t sid = ++f->pty_session;
    f->pty_fd = master;
    f->pty_pid = pid;
    f->pty_rfd = master;
    f->pty_rpid = pid;
    f->pty_rsid = sid;
    int ok = pthread_create(&f->pty_thr, NULL, pty_reader, f) == 0;
    f->pty_has_thr = ok;
    pthread_mutex_unlock(&f->pty_mu);
    if (!ok) {
        kill(-pid, SIGKILL);
        close(master);
        while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
        pthread_mutex_lock(&f->pty_mu);
        f->pty_fd = -1; f->pty_pid = 0;
        pthread_mutex_unlock(&f->pty_mu);
        set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "cannot start shell reader thread");
        return;
    }
    r->which_body = tinkerglass_control_v1_Response_shell_opened_tag;
    r->body.shell_opened.session = sid;
}

static void do_shell_input(iface *f, const tinkerglass_control_v1_ShellInput *q, response *r) {
    pthread_mutex_lock(&f->pty_mu);
    int fd = (f->pty_session == q->session) ? f->pty_fd : -1;
    int rc = 0;
    if (fd >= 0 && q->data.size > 0) rc = write_all(fd, q->data.bytes, q->data.size);
    pthread_mutex_unlock(&f->pty_mu);
    if (fd < 0) set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "no open shell session %u", (unsigned)q->session);
    else if (rc < 0) set_msg(r, tinkerglass_control_v1_Code_CODE_IO, "shell write: %s", strerror(errno));
}

static void do_shell_resize(iface *f, const tinkerglass_control_v1_ShellResize *q, response *r) {
    pthread_mutex_lock(&f->pty_mu);
    int fd = (f->pty_session == q->session) ? f->pty_fd : -1;
    if (fd >= 0) {
        struct winsize ws = { .ws_row = (unsigned short)q->rows, .ws_col = (unsigned short)q->cols };
        ioctl(fd, TIOCSWINSZ, &ws);
    }
    pthread_mutex_unlock(&f->pty_mu);
    if (fd < 0) set_msg(r, tinkerglass_control_v1_Code_CODE_NOT_FOUND, "no open shell session %u", (unsigned)q->session);
}

static void do_shell_close(iface *f, const tinkerglass_control_v1_ShellClose *q) {
    pthread_mutex_lock(&f->pty_mu);
    int match = !q->session || f->pty_session == q->session;
    pthread_mutex_unlock(&f->pty_mu);
    if (match) pty_close(f);
}

static void handle_request(iface *f, const tinkerglass_control_v1_Request *q, response *r) {
    r->id = q->id;
    if (g_adb) tgc_legacy_data();     /* an install of 0.3.0 or older keeps its data elsewhere */
    ctx c = { f, q->id };
    switch (q->which_body) {
    case tinkerglass_control_v1_Request_launch_tag: do_launch(&q->body.launch, r); break;
    case tinkerglass_control_v1_Request_status_tag: do_status(r); break;
    case tinkerglass_control_v1_Request_get_config_tag: do_get_config(&q->body.get_config, r); break;
    case tinkerglass_control_v1_Request_set_config_tag: do_set_config(&q->body.set_config, r); break;
    case tinkerglass_control_v1_Request_read_file_tag: do_read_file(&q->body.read_file, r); break;
    case tinkerglass_control_v1_Request_write_file_tag: do_write_file(&q->body.write_file, r); break;
    case tinkerglass_control_v1_Request_disk_usage_tag: do_disk_usage(r); break;
    case tinkerglass_control_v1_Request_reload_tag: do_reload(r); break;
    case tinkerglass_control_v1_Request_get_schema_tag: do_get_schema(&q->body.get_schema, r); break;
    case tinkerglass_control_v1_Request_power_tag: do_power(&q->body.power, r); break;
    case tinkerglass_control_v1_Request_start_tag: do_start(&c, r); break;
    case tinkerglass_control_v1_Request_stop_tag: do_stop(&c, r); break;
    case tinkerglass_control_v1_Request_boot_tag: do_boot(&c, &q->body.boot, r); break;
    case tinkerglass_control_v1_Request_stage_tag: do_stage(r); break;
    case tinkerglass_control_v1_Request_commit_tag: do_commit(&c, &q->body.commit, r); break;
    case tinkerglass_control_v1_Request_settle_tag: do_settle(&c, &q->body.settle, r); break;
    case tinkerglass_control_v1_Request_revert_tag: do_revert(&c, &q->body.revert, r); break;
    case tinkerglass_control_v1_Request_rollback_tag: do_rollback(&c, r); break;
    case tinkerglass_control_v1_Request_uninstall_tag: do_uninstall(&c, &q->body.uninstall, r); break;
    case tinkerglass_control_v1_Request_leave_ram_tag: do_leave_ram(&c, r); break;
    case tinkerglass_control_v1_Request_switch_version_tag: do_switch(r); break;
    case tinkerglass_control_v1_Request_usb_tag: do_usb(&c, &q->body.usb, r); break;
    case tinkerglass_control_v1_Request_journal_tag: do_journal(&q->body.journal); break;
    case tinkerglass_control_v1_Request_legacy_tag: do_legacy(r); break;
    case tinkerglass_control_v1_Request_remove_legacy_tag: do_remove_legacy(&c, &q->body.remove_legacy, r); break;
    case tinkerglass_control_v1_Request_shell_exec_tag: do_shell_exec(&c, &q->body.shell_exec, r); break;
    case tinkerglass_control_v1_Request_shell_open_tag: do_shell_open(f, &q->body.shell_open, r); break;
    case tinkerglass_control_v1_Request_shell_input_tag: do_shell_input(f, &q->body.shell_input, r); break;
    case tinkerglass_control_v1_Request_shell_resize_tag: do_shell_resize(f, &q->body.shell_resize, r); break;
    case tinkerglass_control_v1_Request_shell_close_tag: do_shell_close(f, &q->body.shell_close); break;
    default:
        set_msg(r, tinkerglass_control_v1_Code_CODE_UNKNOWN_REQUEST,
                "this tinkerglass version does not know that request (update the mods)");
    }
}

/* ---- framing ------------------------------------------------------------------------------- */

static uint32_t le32(const uint8_t *b) { return b[0] | b[1] << 8 | b[2] << 16 | (uint32_t)b[3] << 24; }

enum { FRAME_OK = 0, FRAME_BAD = 1, FRAME_IO = -1 };

/* One message: reads until the header's length is complete (a transfer may arrive in pieces).
 * FRAME_BAD: not ours (dropped; the next transfer starts fresh). A stream has no transfers: there
 * it reads exactly the header, then exactly the payload, so the next message stays in the stream. */
static int read_frame(const iface *f, uint8_t *buf, size_t *len) {
    int fd = f->out;
    size_t have = 0, want = f->fifo ? FRAME_HDR : BUF_CAP;
    for (;;) {
        if (have >= 1 && buf[0] != FRAME_MAGIC) return FRAME_BAD;
        if (have >= FRAME_HDR) {
            uint32_t n = le32(buf + 4);
            if (buf[1] != FRAME_VERSION || (buf[2] | buf[3]) || n > PAYLOAD_MAX) return FRAME_BAD;
            if (have >= FRAME_HDR + n) { *len = n; return FRAME_OK; }
            if (f->fifo) want = FRAME_HDR + n;
        }
        ssize_t r = read(fd, buf + have, want - have);
        if (r < 0 && errno == EINTR && !g_term) continue;
        if (r < 0) return FRAME_IO;
        if (r == 0) {
            /* a zero-length packet ends a transfer of whole packets; on a stream it is the end of
             * the client */
            if (f->fifo) { errno = 0; return FRAME_IO; }
            continue;
        }
        have += (size_t)r;
    }
}

static int write_all(int fd, const uint8_t *b, size_t n) {
    while (n) {
        ssize_t w = write(fd, b, n);
        if (w < 0 && errno == EINTR && !g_term) continue;
        if (w <= 0) return -1;
        b += w;
        n -= (size_t)w;
    }
    return 0;
}

static int encode_frame(uint8_t *dst, size_t cap, const server_msg *m, const char *who) {
    if (cap < FRAME_HDR) return -1;
    pb_ostream_t os = pb_ostream_from_buffer(dst + FRAME_HDR, cap - FRAME_HDR);
    if (!pb_encode(&os, tinkerglass_control_v1_ServerMessage_fields, m)) {
        lg('E', "%s: cannot encode a reply: %s", who, PB_GET_ERROR(&os));
        return -1;
    }
    uint32_t n = (uint32_t)os.bytes_written;
    dst[0] = FRAME_MAGIC; dst[1] = FRAME_VERSION; dst[2] = dst[3] = 0;
    dst[4] = n & 0xff; dst[5] = n >> 8 & 0xff; dst[6] = n >> 16 & 0xff; dst[7] = n >> 24;
    return (int)(FRAME_HDR + n);
}

static int send_raw(iface *f, const uint8_t *buf, size_t len) {
    pthread_mutex_lock(&f->wmu);
    int rc = f->in < 0 ? -1 : write_all(f->in, buf, len);
    if (rc == 0 && !f->fifo && len % PACKET == 0) {
        ssize_t z = write(f->in, buf, 0);            /* a zero-length packet ends the transfer */
        (void)z;
    }
    pthread_mutex_unlock(&f->wmu);
    return rc;
}

static int send_msg(iface *f, const server_msg *m) {
    static __thread uint8_t out[FRAME_HDR + PAYLOAD_MAX];
    int len = encode_frame(out, sizeof out, m, f->name);
    if (len < 0) return 0;
    return send_raw(f, out, (size_t)len);
}

/* ---- events -------------------------------------------------------------------------------- */

/* what identifies a file's or directory's state: a rename, a write or a removal changes it */
static long long stamp_of(const char *path) {
    struct stat st;
    if (stat(path, &st) < 0) return 0;
    return (long long)st.st_ino * 1000003LL + (long long)st.st_size * 7919LL +
           (long long)st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec;
}

/* the session's state as tgd keeps it: its run files and the state folder (armed, kill switch,
 * last crash) */
static long long status_stamp(void) {
    static const char *const run[] = { TG_FILE_SESSION, TG_FILE_HEALTH, TG_FILE_CRASH };
    char p[TGC_PATH_MAX];
    long long s = 0;
    for (size_t i = 0; i < sizeof run / sizeof run[0]; i++) {
        tgc_join(p, sizeof p, TG_PATH_RUN, run[i]);
        s = s * 31 + stamp_of(p);
    }
    tgc_path(p, sizeof p, TG_PATH_STATE);
    return s * 31 + stamp_of(p);
}

#define MAX_CONFS 40
typedef struct { char mod[64]; long long stamp; } conf_stamp;

/* every config/<mod>.conf with its stamp; returns how many */
static int conf_stamps(conf_stamp *out) {
    char dir[TGC_PATH_MAX], p[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, TG_PATH_CONFIG);
    DIR *d = opendir(dir);
    if (!d) return 0;
    int n = 0;
    struct dirent *e;
    while (n < MAX_CONFS && (e = readdir(d))) {
        size_t l = strlen(e->d_name);
        if (l <= 5 || l - 5 >= sizeof out[0].mod || strcmp(e->d_name + l - 5, ".conf")) continue;
        memcpy(out[n].mod, e->d_name, l - 5);
        out[n].mod[l - 5] = 0;
        snprintf(p, sizeof p, "%s/%s", dir, e->d_name);
        out[n].stamp = stamp_of(p);
        n++;
    }
    closedir(d);
    return n;
}

static void send_event(iface *f, const tinkerglass_control_v1_Event *ev) {
    static __thread server_msg m;
    memset(&m, 0, sizeof m);
    m.which_body = tinkerglass_control_v1_ServerMessage_event_tag;
    m.body.event = *ev;
    send_msg(f, &m);
}

#define TOPIC(t) (1u << tinkerglass_control_v1_Topic_##t)

/* The log's lines since the subscription: whole lines, at most a LogLines' worth per event, a
 * few events a tick; a rotated log (another inode) is read from its start. */
typedef struct log_tail { int on; ino_t ino; off_t off; } log_tail;

static void log_events(iface *f, log_tail *t, int subscribed) {
    char p[TGC_PATH_MAX];
    tgc_join(p, sizeof p, TG_PATH_LOG, TG_FILE_LOG);
    struct stat st;
    int have = stat(p, &st) == 0;
    if (!subscribed) { t->on = 0; return; }
    if (!t->on) {                        /* from now: the history is ReadFile's */
        t->on = 1;
        t->ino = have ? st.st_ino : 0;
        t->off = have ? st.st_size : 0;
        return;
    }
    if (!have) return;
    if (st.st_ino != t->ino || st.st_size < t->off) { t->ino = st.st_ino; t->off = 0; }
    if (st.st_size == t->off) return;
    int fd = open(p, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    static __thread tinkerglass_control_v1_Event ev;
    for (int n = 0; n < 8; n++) {
        memset(&ev, 0, sizeof ev);
        char *b = ev.body.log.text;
        ssize_t k = pread(fd, b, sizeof ev.body.log.text - 1, t->off);
        if (k <= 0) break;
        b[k] = 0;
        char *nl = memrchr(b, '\n', (size_t)k);
        if (!nl) {
            if (k < (ssize_t)sizeof ev.body.log.text - 1) break;   /* a line still being written */
            nl = b + k - 1;                                          /* longer than an event: cut */
        }
        nl[1] = 0;
        t->off += nl - b + 1;
        ev.which_body = tinkerglass_control_v1_Event_log_tag;
        send_event(f, &ev);
    }
    close(fd);
}

/* One per interface: looks at the session state and the config files twice a second and tells
 * the interface's subscriber what changed, and sends the log's new lines. A write blocks while no client reads the interface;
 * that holds up this interface's events only. */
static void *event_thread(void *arg) {
    iface *f = arg;
    sigset_t s;
    sigemptyset(&s);
    sigaddset(&s, SIGTERM);
    sigaddset(&s, SIGINT);
    pthread_sigmask(SIG_BLOCK, &s, NULL);
    static __thread conf_stamp was[MAX_CONFS], now[MAX_CONFS];
    long long status = status_stamp();
    int nwas = conf_stamps(was);
    log_tail tail = { 0 };
    while (!g_term) {
        tgc_sleep_ms(500);
        unsigned topics = atomic_load(&f->topics);
        long long st = status_stamp();
        int nnow = conf_stamps(now);
        tinkerglass_control_v1_Event ev;
        if ((topics & TOPIC(TOPIC_STATUS)) && st != status) {
            memset(&ev, 0, sizeof ev);
            ev.which_body = tinkerglass_control_v1_Event_status_tag;
            send_event(f, &ev);
        }
        if (topics & TOPIC(TOPIC_CONFIG)) {
            for (int i = 0; i < nnow; i++) {
                int j = 0;
                while (j < nwas && strcmp(was[j].mod, now[i].mod)) j++;
                if (j < nwas && was[j].stamp == now[i].stamp) continue;
                memset(&ev, 0, sizeof ev);
                ev.which_body = tinkerglass_control_v1_Event_config_tag;
                snprintf(ev.body.config.mod, sizeof ev.body.config.mod, "%s", now[i].mod);
                send_event(f, &ev);
            }
        }
        log_events(f, &tail, (topics & TOPIC(TOPIC_LOG)) != 0);
        status = st;
        memcpy(was, now, sizeof now[0] * (size_t)nnow);
        nwas = nnow;
    }
    atomic_store(&f->ev_done, 1);
    return NULL;
}

/* ---- one interface ------------------------------------------------------------------------- */

/* Answer a Hello of another protocol with Welcome + Closing in one write: on USB FunctionFS,
 * a second write blocks forever if the refused client closes right after reading Welcome. */
static int refuse(iface *f, const tinkerglass_control_v1_Hello *h, const server_msg *welcome) {
    static __thread server_msg cl;
    static __thread uint8_t out[2 * (FRAME_HDR + 512)];
    memset(&cl, 0, sizeof cl);
    cl.which_body = tinkerglass_control_v1_ServerMessage_event_tag;
    cl.body.event.which_body = tinkerglass_control_v1_Event_closing_tag;
    snprintf(cl.body.event.body.closing.reason, sizeof cl.body.event.body.closing.reason,
             "this tinkerglass (%s) speaks control protocol %d, \"%s\" speaks %u: update %s", TG_BUILD_VERSION, PROTOCOL,
             h->client, (unsigned)h->protocol, h->protocol < PROTOCOL ? (h->client[0] ? h->client : "the client")
                                                                      : "tinkerglass on the goggles");
    lg('W', "%s: %s", f->name, cl.body.event.body.closing.reason);
    int n1 = encode_frame(out, sizeof out, welcome, f->name);
    if (n1 < 0) return 0;
    int n2 = encode_frame(out + n1, sizeof out - (size_t)n1, &cl, f->name);
    if (n2 < 0) return send_raw(f, out, (size_t)n1);
    return send_raw(f, out, (size_t)(n1 + n2));
}

static void serve(iface *f) {
    static __thread uint8_t buf[BUF_CAP];
    static __thread client_msg in;
    static __thread server_msg out;
    int bad = 0;
    while (!g_term) {
        size_t len = 0;
        int r = read_frame(f, buf, &len);
        if (r == FRAME_IO) {
            /* a host's client leaving is the normal end, not worth a line */
            if (!g_term && (!g_adb || errno)) lg('I', "%s: closed (%s)", f->name, errno ? strerror(errno) : "end of input");
            pty_close(f);
            return;
        }
        if (r == FRAME_BAD) {
            if (bad++ < 3) lg('W', "%s: dropped a transfer that is not a control frame", f->name);
            continue;
        }
        memset(&in, 0, sizeof in);
        pb_istream_t is = pb_istream_from_buffer(buf + FRAME_HDR, len);
        if (!pb_decode(&is, tinkerglass_control_v1_ClientMessage_fields, &in)) {
            if (bad++ < 3) lg('W', "%s: undecodable message: %s", f->name, PB_GET_ERROR(&is));
            continue;
        }
        memset(&out, 0, sizeof out);
        if (f->refused && in.which_body != tinkerglass_control_v1_ClientMessage_hello_tag) continue;
        switch (in.which_body) {
        case tinkerglass_control_v1_ClientMessage_hello_tag: {
            const tinkerglass_control_v1_Hello *h = &in.body.hello;
            lg('I', "%s: hello from \"%s\" (role %d, protocol %u)", f->name, h->client, (int)h->role,
               (unsigned)h->protocol);
            pty_close(f);
            atomic_store(&f->topics, 0);
            out.which_body = tinkerglass_control_v1_ServerMessage_welcome_tag;
            tinkerglass_control_v1_Welcome *w = &out.body.welcome;
            w->protocol = PROTOCOL;
            snprintf(w->version, sizeof w->version, "%s", TG_BUILD_VERSION);
            w->interface = (uint32_t)f->n;
            f->refused = h->protocol != PROTOCOL;
            atomic_store(&f->greeted, !f->refused);
            if (f->refused) {
                if (refuse(f, h, &out) < 0) return;
                if (g_adb) return;       /* --socket: one client, and it is told */
                continue;
            }
            break;
        }
        case tinkerglass_control_v1_ClientMessage_subscribe_tag: {
            unsigned t = 0;
            for (pb_size_t i = 0; i < in.body.subscribe.topics_count; i++)
                if (in.body.subscribe.topics[i] > 0 && in.body.subscribe.topics[i] < 32) t |= 1u << in.body.subscribe.topics[i];
            atomic_store(&f->topics, t);
            continue;                    /* no answer */
        }
        case tinkerglass_control_v1_ClientMessage_request_tag:
            out.which_body = tinkerglass_control_v1_ServerMessage_response_tag;
            handle_request(f, &in.body.request, &out.body.response);
            break;
        default:
            continue;                    /* a newer client's message this server does not know */
        }
        int sent = send_msg(f, &out);
        run_after(f);                    /* a request that ends the session: once its answer is out */
        if (sent < 0) {
            if (!g_term) lg('I', "%s: write failed (%s)", f->name, strerror(errno));
            pty_close(f);
            return;
        }
    }
    pty_close(f);
}

static void *iface_thread(void *arg) {
    iface *f = arg;
    sigset_t s;
    sigemptyset(&s);
    sigaddset(&s, SIGTERM);
    sigaddset(&s, SIGINT);
    pthread_sigmask(SIG_BLOCK, &s, NULL);       /* the main thread handles those */
    char dir[TGC_PATH_MAX], ep_out[TGC_PATH_MAX + 8], ep_in[TGC_PATH_MAX + 8];
    char abs[64];
    snprintf(abs, sizeof abs, "/dev/usb-ffs/%s", g_func[f->n]);
    tgc_path(dir, sizeof dir, abs);
    snprintf(ep_out, sizeof ep_out, "%s/ep1", dir);
    snprintf(ep_in, sizeof ep_in, "%s/ep2", dir);
    int said_missing = 0, said_open = 0;
    while (!g_term) {
        if (access(ep_out, F_OK) || access(ep_in, F_OK)) {
            if (!said_missing++) lg('I', "%s: no endpoints at %s (the USB mode is off); waiting", f->name, dir);
            tgc_sleep_ms(1000);
            continue;
        }
        said_missing = 0;
        f->out = open(ep_out, O_RDONLY | O_CLOEXEC);
        int in = f->out < 0 ? -1 : open(ep_in, O_WRONLY | O_CLOEXEC);
        pthread_mutex_lock(&f->wmu);
        f->in = in;
        pthread_mutex_unlock(&f->wmu);
        if (f->out < 0 || f->in < 0) {
            if (!g_term) lg('W', "%s: cannot open its endpoints: %s", f->name, strerror(errno));
        } else {
            struct stat st;
            f->fifo = fstat(f->out, &st) == 0 && S_ISFIFO(st.st_mode);
            f->refused = 0;
            atomic_store(&f->greeted, 0);
            if (!said_open++) lg('I', "%s: serving %s", f->name, dir);
            serve(f);
        }
        pthread_mutex_lock(&f->wmu);
        if (f->in >= 0) close(f->in);
        f->in = -1;
        pthread_mutex_unlock(&f->wmu);
        if (f->out >= 0) close(f->out);
        f->out = -1;
        atomic_store(&f->topics, 0);
        if (!g_term) tgc_sleep_ms(500);         /* not a busy loop while the function is down */
    }
    atomic_store(&f->done, 1);
    return NULL;
}

/* ---- main ---------------------------------------------------------------------------------- */

/* The server ends (the session stops, or switches and starts a new server): a client keeps its
 * interface across that and would talk to the next server without knowing that its subscription
 * is gone. A Closing tells it to reconnect. A client that does not read could block the write, so
 * each goes from a thread of its own and the server waits for them at most 300 ms. */
static void *say_closing(void *arg) {
    iface *f = arg;
    tinkerglass_control_v1_Event ev;
    memset(&ev, 0, sizeof ev);
    ev.which_body = tinkerglass_control_v1_Event_closing_tag;
    snprintf(ev.body.closing.reason, sizeof ev.body.closing.reason, "the server stops (the session stops or restarts)");
    send_event(f, &ev);
    atomic_store(&f->greeted, 0);
    return NULL;
}

static void closing_all(void) {
    for (int i = 0; i < NIF; i++) {
        pthread_t t;
        if (!atomic_load(&g_if[i].greeted) || pthread_create(&t, NULL, say_closing, &g_if[i]) != 0) {
            atomic_store(&g_if[i].greeted, 0);
            continue;
        }
        pthread_detach(t);
    }
    for (int t = 0; t < 30; t++) {
        int left = 0;
        for (int i = 0; i < NIF; i++) left += atomic_load(&g_if[i].greeted);
        if (!left) break;
        tgc_sleep_ms(10);
    }
}

static void wake_and_wait(int started) {
    /* wake the threads out of their blocking calls; bounded */
    for (int t = 0; t < 40; t++) {
        int left = 0;
        for (int i = 0; i < NIF; i++) {
            if ((started >> i & 1) && !atomic_load(&g_if[i].done)) { left++; pthread_kill(g_if[i].thread, SIGUSR1); }
            if ((started >> (i + NIF) & 1) && !atomic_load(&g_if[i].ev_done)) { left++; pthread_kill(g_if[i].ev_thread, SIGUSR1); }
        }
        if (!left) break;
        tgc_sleep_ms(50);
    }
}

/* The other builds' server folders in the temp folder (host-<sha16>), not this one's: one copy
 * per host build would pile up until the next boot. A running server whose files go keeps running;
 * its host pushes them again next time. */
static void remove_other_servers(const char *tmp) {
    char exe[TGC_PATH_MAX], own[TGC_PATH_MAX], p[TGC_PATH_MAX];
    ssize_t k = readlink("/proc/self/exe", exe, sizeof exe - 1);
    exe[k > 0 ? k : 0] = 0;
    char *slash = strrchr(exe, '/');
    snprintf(own, sizeof own, "%.*s", slash ? (int)(slash - exe) : 0, exe);
    DIR *d = opendir(tmp);
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (strncmp(e->d_name, "host-", 5)) continue;
        snprintf(p, sizeof p, "%s/%s", tmp, e->d_name);
        if (!strcmp(p, own)) continue;
        if (tgc_rm_rf(p) < 0) lg('W', "cannot remove another build's server %s: %s", p, strerror(errno));
    }
    closedir(d);
}

static int g_client = -1;

/* stdin is the host's ADB shell: it ends when the host or its adb goes away. Then so does this
 * server, connected or not (the client's socket is shut down, which ends serve()). */
static void *stdin_watch(void *arg) {
    (void)arg;
    sigset_t s;
    sigfillset(&s);
    pthread_sigmask(SIG_BLOCK, &s, NULL);
    char b[256];
    for (;;) {
        ssize_t r = read(0, b, sizeof b);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
    }
    g_term = 1;
    int c = g_client;
    if (c >= 0) shutdown(c, SHUT_RDWR);
    return NULL;
}

/* The name of an abstract socket: what a host may pass, nothing to escape anywhere. */
static int valid_name(const char *n) {
    size_t l = strlen(n);
    if (!l || l > 64) return 0;
    for (const char *c = n; *c; c++)
        if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '-' || *c == '_' || *c == '.')) return 0;
    return 1;
}

/* One client on the abstract socket @name, in this thread; its events from an event thread, as on
 * an interface. The listening socket closes at the first client: a second one is refused. */
static int serve_socket(const char *name) {
    char tmp[TGC_PATH_MAX];
    if (selinux_enforcing() == 1) {
        /* the kernel's flag takes a moment to show: wait for it */
        selinux_permissive("link", "adb");
        int e = 1;
        for (int t = 0; t < 6000 && (e = selinux_enforcing()) == 1; t += 100) tgc_sleep_ms(100);
        if (e == 1) {
            lg('E', "adb: SELinux stays enforcing; refusing to serve");
            printf("enforcing\n");
            fflush(stdout);
            return 3;
        }
    }
    if (tgc_tmp_dir(tmp, sizeof tmp) < 0) lg('W', "temp folder %s: %s", TG_PATH_TMP, strerror(errno));
    else remove_other_servers(tmp);
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    size_t l = strlen(name);
    memcpy(a.sun_path + 1, name, l);              /* sun_path[0] = 0: abstract, nothing on disk */
    socklen_t al = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + l);
    int ls = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (ls < 0 || bind(ls, (struct sockaddr *)&a, al) < 0 || listen(ls, 1) < 0) {
        lg('E', "adb: cannot listen on @%s: %s", name, strerror(errno));
        return 1;
    }
    pthread_t watch;
    if (pthread_create(&watch, NULL, stdin_watch, NULL) == 0) pthread_detach(watch);
    printf("listening %s\n", name);
    fflush(stdout);
    struct pollfd pf = { .fd = ls, .events = POLLIN };
    int64_t end = tgc_mono_ms() + TG_LIMIT_LINK_ACCEPT_MS;
    int c = -1;
    while (!g_term && c < 0) {
        int64_t left = end - tgc_mono_ms();
        if (left <= 0) break;
        int r = poll(&pf, 1, left > 200 ? 200 : (int)left);  /* short: g_term from the stdin watch */
        if (r > 0) c = accept4(ls, NULL, NULL, SOCK_CLOEXEC);
        else if (r < 0 && errno != EINTR) break;
    }
    close(ls);
    if (c < 0) {
        lg('W', "adb: %s", g_term ? "the host's shell closed before it connected" : "nobody connected in time");
        return 1;
    }
    g_client = c;
    if (g_term) shutdown(c, SHUT_RDWR);          /* the watch may have looked before g_client was set */
    iface *f = &g_if[0];
    *f = (iface){ .n = 0, .out = c, .in = c, .fifo = 1, .name = "adb", .pty_fd = -1 };
    pthread_mutex_init(&f->wmu, NULL);
    pthread_mutex_init(&f->pty_mu, NULL);
    int started = pthread_create(&f->ev_thread, NULL, event_thread, f) == 0 ? 1 << NIF : 0;
    atomic_store(&f->done, 1);
    serve(f);
    g_term = 1;
    wake_and_wait(started);
    return 0;
}

int main(int argc, char **argv) {
    g_adb = argc == 3 && !strcmp(argv[1], "--socket") && valid_name(argv[2]);
    if (!g_adb && (argc != 2 || argv[1][0] != '/')) {
        fprintf(stderr, "usage: tinkerglass_link <version dir>     (tgd starts it with the session)\n"
                        "       tinkerglass_link --socket <name>   (a host, over ADB: [A-Za-z0-9._-], at most 64)\n");
        return 2;
    }
    umask(022);                                  /* the ADB shell's is 000 */
    if (!g_adb) snprintf(g_version_dir, sizeof g_version_dir, "%s", argv[1]);
    prctl(PR_SET_PDEATHSIG, SIGTERM);            /* never outlive tgd (or the host's shell) */

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_term;                     /* no SA_RESTART: blocking calls return */
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);                /* adbd's, when the host's adb went away */
    sa.sa_handler = on_wake;
    sigaction(SIGUSR1, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    if (g_adb) _exit(serve_socket(argv[2]));

    char lock[TGC_PATH_MAX];
    tgc_join(lock, sizeof lock, TG_PATH_RUN, TG_FILE_LINK_LOCK);
    int lfd = open(lock, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (lfd >= 0 && flock(lfd, LOCK_EX | LOCK_NB) < 0) {
        lg('E', "another link holds %s; exiting", lock);
        _exit(1);
    }
    lg('I', "started (protocol %d, build %s)", PROTOCOL, TG_BUILD_VERSION);

    int started = 0;
    for (int i = 0; i < NIF; i++) {
        g_if[i] = (iface){ .n = i, .out = -1, .in = -1, .pty_fd = -1 };
        snprintf(g_if[i].name, sizeof g_if[i].name, "control %d", i);
        pthread_mutex_init(&g_if[i].wmu, NULL);
        pthread_mutex_init(&g_if[i].pty_mu, NULL);
        if (pthread_create(&g_if[i].thread, NULL, iface_thread, &g_if[i]) != 0) {
            lg('E', "control %d: no thread", i);
            atomic_store(&g_if[i].done, 1);
        } else started |= 1 << i;
        if (pthread_create(&g_if[i].ev_thread, NULL, event_thread, &g_if[i]) != 0) {
            lg('E', "control %d: no event thread", i);
            atomic_store(&g_if[i].ev_done, 1);
        } else started |= 1 << (i + NIF);
    }
    while (!g_term) tgc_sleep_ms(200);
    closing_all();
    wake_and_wait(started);
    lg('I', "stopped");
    _exit(0);
}
