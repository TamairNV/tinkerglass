/*
 * natartos, the modding tool tinkerglass replaces: find it (shared with core.link, which answers
 * GetLegacy) and remove it (`tgd natartos remove`, run from the staged bundle before a real
 * install commits). natartos has no init script, so it only runs when a tool started it from a
 * shell; its files alone are inactive. Removal is refused while it runs (a restart ends it).
 *
 * Only natartos' own files go; its precompiled_sepolicy backup is NOT copied back (natartos never
 * changed that file, and rewriting a boot-critical file is the risky part). Its leftovers in /data
 * (state files, and the temp files and pushed bridge of natartos-era PC streaming in
 * /data/local/tmp) go too, also when /vendor/natartos is gone already.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <dirent.h>
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>

#include "tgd.h"

#define LOCAL_TMP "/data/local/tmp"
/* natartos' files outside its own folder on /vendor */
static const char *const VENDOR_EXTRA[] = { "/vendor/custom/extern_bitmap", "/vendor/etc/init/persist_adb.rc" };
static const char *const DATA_FILES[] = {
    "/data/.natartos_bootcount", "/data/.natartos_status", "/data/.natartos_disabled",
    LOCAL_TMP "/open_log.txt", LOCAL_TMP "/dm_noverity",
    /* natartos-era PC streaming (eyepiece_bridge, pushed by eyepiece-pc): binary, lock */
    LOCAL_TMP "/eyepiece", LOCAL_TMP "/eyepiece.lock",
};
/* name prefixes in /data/local/tmp */
static const char *const TMP_PREFIXES[] = { "natartos", "fb_", "screencap.", "debug_script_", "eyepiece.log" };

/* A process whose command line names natartos' inject.sh. */
static int natartos_running(void) {
    DIR *d = opendir("/proc");
    if (!d) return 0;
    int found = 0;
    struct dirent *e;
    while (!found && (e = readdir(d))) {
        if (e->d_name[0] < '1' || e->d_name[0] > '9') continue;
        char p[64], cmd[1024];
        snprintf(p, sizeof p, "/proc/%s/cmdline", e->d_name);
        long n = tgc_read(p, cmd, sizeof cmd);
        for (long i = 0; i < n; i++) if (!cmd[i]) cmd[i] = ' ';
        found = n > 0 && strstr(cmd, "natartos/inject.sh") != NULL;
    }
    closedir(d);
    return found;
}

/* Calls fn for each leftover in /data; stops at the first that returns non-zero. */
static int each_leftover(int (*fn)(const char *real)) {
    char real[TGC_PATH_MAX];
    for (size_t i = 0; i < sizeof DATA_FILES / sizeof DATA_FILES[0]; i++) {
        tgc_path(real, sizeof real, DATA_FILES[i]);
        if (tgc_exists(real) && fn(real)) return 1;
    }
    char dir[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, LOCAL_TMP);
    DIR *d = opendir(dir);
    if (!d) return 0;
    int stop = 0;
    struct dirent *e;
    while (!stop && (e = readdir(d))) {
        for (size_t i = 0; i < sizeof TMP_PREFIXES / sizeof TMP_PREFIXES[0]; i++) {
            if (strncmp(e->d_name, TMP_PREFIXES[i], strlen(TMP_PREFIXES[i]))) continue;
            snprintf(real, sizeof real, "%s/%s", dir, e->d_name);
            stop = fn(real);
            break;
        }
    }
    closedir(d);
    return stop;
}

static int found(const char *real) { (void)real; return 1; }

void tgd_legacy_detect(tgd_legacy *l) {
    char root[TGC_PATH_MAX], p[TGC_PATH_MAX + 16], m[4096];
    memset(l, 0, sizeof *l);
    tgc_path(root, sizeof root, TG_PATH_LEGACY_NATARTOS);
    l->present = tgc_is_dir(root);
    snprintf(p, sizeof p, "%s/manifest.json", root);
    const char *v = l->present && tgc_read(p, m, sizeof m) > 0 ? strstr(m, "\"natartos_version\"") : NULL;
    if (v && (v = strchr(v + 18, '"'))) {
        size_t n = strcspn(v + 1, "\"");
        snprintf(l->version, sizeof l->version, "%.*s", (int)(n < sizeof l->version ? n : sizeof l->version - 1), v + 1);
    }
    l->running = natartos_running();
    l->leftovers = each_leftover(found);
}

static int removed(const char *real) {
    if (tgc_rm_rf(real) < 0) tgc_log('W', "tgd", "natartos: cannot remove %s: %s", real, strerror(errno));
    return 0;
}

/* The natartos-era PC bridge pushed to /data/local/tmp (eyepiece-pc started it from a shell). */
static void stop_old_bridge(void) {
    char dir[TGC_PATH_MAX];
    tgc_path(dir, sizeof dir, LOCAL_TMP);
    size_t dl = strlen(dir);
    DIR *d = opendir("/proc");
    if (!d) return;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (e->d_name[0] < '1' || e->d_name[0] > '9') continue;
        char p[64], exe[TGC_PATH_MAX];
        snprintf(p, sizeof p, "/proc/%s/exe", e->d_name);
        ssize_t k = readlink(p, exe, sizeof exe - 1);
        if (k <= 0) continue;
        exe[k] = 0;
        if (!strncmp(exe, dir, dl) && !strcmp(exe + dl, "/eyepiece")) kill(atoi(e->d_name), SIGTERM);
    }
    closedir(d);
}

int cmd_natartos(int remove) {
    tgd_legacy l;
    tgd_legacy_detect(&l);
    if (!remove) {
        if (!l.present && !l.leftovers) { puts("no natartos"); return 0; }
        printf("natartos%s%s%s%s\n", l.version[0] ? " " : "", l.version, l.present ? " on /vendor" : "",
               l.running ? ", running" : l.leftovers ? ", leftovers in /data" : "");
        return 0;
    }
    if (l.running) return tgd_fail("natartos is running: restart the goggles, then try again");
    if (l.present) {
        if (tgd_lock_vendor(LOCK_EX) < 0) return tgd_fail("cannot lock /vendor: %s", strerror(errno));
        char root[TGC_PATH_MAX], p[TGC_PATH_MAX];
        tgc_path(root, sizeof root, TG_PATH_LEGACY_NATARTOS);
        tgc_log('I', "tgd", "removing natartos%s%s from %s", l.version[0] ? " " : "", l.version, TG_PATH_LEGACY_NATARTOS);
        if (plat_remount(TG_PATH_VENDOR_MOUNT, 1) < 0) {
            plat_remount(TG_PATH_VENDOR_MOUNT, 0);
            return tgd_fail("cannot remount /vendor read-write");
        }
        int fail = tgc_rm_rf(root) < 0;
        for (size_t i = 0; i < sizeof VENDOR_EXTRA / sizeof VENDOR_EXTRA[0]; i++) {
            tgc_path(p, sizeof p, VENDOR_EXTRA[i]);
            if (tgc_exists(p) && tgc_rm_rf(p) < 0) fail = 1;
        }
        sync();
        if (plat_remount(TG_PATH_VENDOR_MOUNT, 0) < 0 || plat_is_ro(TG_PATH_VENDOR_MOUNT) != 1)
            return tgd_fail("/vendor is NOT read-only after removing natartos; power-cycle the goggles");
        if (fail || tgc_exists(root)) return tgd_fail("%s is still there", TG_PATH_LEGACY_NATARTOS);
    }
    if (l.leftovers) {
        tgc_log('I', "tgd", "removing natartos-era leftovers from /data");
        stop_old_bridge();
        each_leftover(removed);
    }
    puts(l.present || l.leftovers ? "natartos removed; /vendor is read-only" : "no natartos");
    return 0;
}
