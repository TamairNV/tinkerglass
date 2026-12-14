/*
 * aircraft_list — hide aircraft from the goggles' Select Aircraft list (view.h).
 *
 * The list (libew_gls.so, DuStatusMenu) reads a table of product types in the global
 * UavSwitchDataSource: its menu data source answers Size and At(row) from that table, and the
 * radio group skips a row whose At is NULL (mods/analog/RE-aircraft-switch.md, "Tiles"). This
 * preload wraps only At, exported and bound by symbol in the class vtable, and returns NULL for a
 * hidden row. Size, the table and the radio mark (OnGet/OnSetToSetUavType) are not wrapped, so an
 * aircraft that pairs or is switched to from the remote controller is still accepted, and rows
 * another mod adds stay visible. The row the radio mark is on stays listed even when hidden; while
 * analog is on the mark is on ANALOG, so a hidden aircraft is then hidden too, but the list never
 * drops to no aircraft at all (view.h).
 *
 * Checked on the goggles: the radio group gives each tile the index it asked At for, skipped rows
 * counted, so the radio mark's getter and setter keep seeing table indices and nothing needs
 * translating.
 *
 * Layout of UavSwitchDataSource on 01.00.1600 (Ghidra, DuStatusMenu.c's bounds checks): the
 * selected table index at +0x230, the table int[13] at +0x238, its length at +0x26c.
 * Settings are live: they apply the next time the list opens.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dlfcn.h>
#include <stdio.h>

#include "tg.h"
#include "tg_sym.h"
#include "view.h"

TG_MOD("aircraft_list");

#define DS_SELECTED 0x230
#define DS_TABLE 0x238
#define DS_LENGTH 0x26c

typedef void *(*at_fn)(void *self, int row);
typedef void *(*auto_fn)(void *ref, void *vmt);
typedef int (*get_fn)(void *self);

static const tg_host *H;
static int g_ready;                  /* tg_mod_init ran */
static int g_active;                 /* DJI's data source was found */
static unsigned g_hide;              /* view.h: bit i hides AL_TYPES[i] */
static auto_fn g_auto;               /* EwGetAutoObject */
static void *g_ds_ref, *g_ds_vmt;    /* DuStatusMenu::gUavSwitchDataSource */
static at_fn g_at;
static get_fn g_get;                 /* OnGetToSetUavType, first definition */

/* The exported wrapper is preloaded into dji_glasses' children too, where tg_mod_init never ran:
 * resolve the real function lazily. */
#define REAL(var, fn) (var ? var : (var = (__typeof__(var))tg_sym_next(#fn, (const void *)fn)))

static int active(void) { return __atomic_load_n(&g_active, __ATOMIC_ACQUIRE); }

/* On N3 libew_gls.so is dlopen'd RTLD_LOCAL (possibly after tg_mod_init), so resolve lazily
 * on first At as well as at init. */
static int resolve_ew(void) {
    if (active()) return 1;
    if (!__atomic_load_n(&g_ready, __ATOMIC_ACQUIRE)) return 0;
    auto_fn a = g_auto ? g_auto : (auto_fn)tg_sym("EwGetAutoObject");
    void *ref = g_ds_ref ? g_ds_ref : tg_sym("DuStatusMenugUavSwitchDataSource");
    void *vmt = g_ds_vmt ? g_ds_vmt : tg_sym("__vmt_DuStatusMenuUavSwitchDataSource");
    if (!a || !ref || !vmt) return 0;
    g_auto = a;
    g_ds_ref = ref;
    g_ds_vmt = vmt;
    __atomic_store_n(&g_active, 1, __ATOMIC_RELEASE);
    return 1;
}

/* The row the radio mark is on, not +0x230: analog's OnGet wrapper puts the mark on ANALOG, and
 * keeping DJI's selection then lists a hidden aircraft without its mark. OnGet is a plain getter
 * (analog's answers from state Size set), so calling it from At neither recurses nor blocks. */
static int marked_row(const char *ds) {
    if (!g_get) g_get = (get_fn)tg_sym("DuStatusMenuUavSwitchDataSource_OnGetToSetUavType");
    return g_get ? g_get((void *)ds) : *(const int *)(ds + DS_SELECTED);
}

static int row_hidden(int row) {
    const char *p = g_auto(g_ds_ref, g_ds_vmt);
    return p && al_row_hidden((const int *)(p + DS_TABLE), *(const int *)(p + DS_LENGTH),
                              marked_row(p), *(const int *)(p + DS_SELECTED),
                              __atomic_load_n(&g_hide, __ATOMIC_RELAXED), row);
}

__attribute__((visibility("default")))
void *DuStatusMenuUavSwitchItemMenuDataSource_At(void *self, int row) {
    if (!REAL(g_at, DuStatusMenuUavSwitchItemMenuDataSource_At)) return NULL;
    if ((active() || resolve_ew()) && row_hidden(row)) return NULL;   /* the radio group skips it */
    return g_at(self, row);
}

static unsigned read_hide(void) {
    unsigned hide = 0;
    for (int i = 0; i < AL_NTYPES; i++) {
        char key[16], v[8] = "";
        snprintf(key, sizeof key, "show_%d", AL_TYPES[i]);
        H->cfg_get(NULL, key, v, sizeof v);
        if (v[0] == '0') hide |= 1u << i;
    }
    return hide;
}

static void log_hide(unsigned hide) {
    int n = 0;
    for (int i = 0; i < AL_NTYPES; i++) n += hide >> i & 1u;
    TG_LOG(H, TG_INFO, "%d of %d aircraft hidden", n, AL_NTYPES);
}

__attribute__((visibility("default"))) void tg_mod_changed(int what) {
    if (!(what & TG_CHANGED_CONFIG) || !__atomic_load_n(&g_ready, __ATOMIC_ACQUIRE)) return;
    unsigned hide = read_hide();
    if (hide == __atomic_load_n(&g_hide, __ATOMIC_RELAXED)) return;
    __atomic_store_n(&g_hide, hide, __ATOMIC_RELAXED);
    if (active()) log_hide(hide);
}

__attribute__((visibility("default")))
int tg_mod_init(const tg_host *host) {
    H = host;
    __atomic_store_n(&g_hide, read_hide(), __ATOMIC_RELAXED);
    __atomic_store_n(&g_ready, 1, __ATOMIC_RELEASE);
    if (!resolve_ew()) {
        TG_LOG(H, TG_WARN, "DJI's aircraft list not found; it stays complete");
        return 0;   /* harmless: the stock list, not a failed start */
    }
    log_hide(g_hide);
    return 0;
}
