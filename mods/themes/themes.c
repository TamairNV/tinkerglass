/* SPDX-License-Identifier: AGPL-3.0-or-later */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

#include "tg.h"
#include "tg_palette.h"
#include "stock.h"

TG_MOD("themes");

typedef uint32_t (*pack_fn)(int r, int g, int b, int a);
typedef struct { int x1, y1, x2, y2; } ew_rect;
typedef void (*fill_fn)(void *, int, ew_rect, ew_rect, uint32_t, uint32_t, uint32_t, uint32_t, int);
typedef struct { uint32_t magic; int format, w, h; } bitmap;
typedef struct {
    unsigned char *pixels;
    int pitch_x, pitch_y;
    void *reserved[2];
    uint32_t *clut;
} surface;
typedef int (*frame_fn)(const bitmap *, int, surface *);
typedef int (*clut_fn)(const bitmap *, surface *);
typedef int (*update_fn)(void *);
typedef int (*flush_fn)(void *);
typedef int (*clean_fn)(void);
typedef void (*invalidate_fn)(void *, ew_rect);

/* The real functions, resolved at init or by the first call that finds them missing. */
static void *g_pack, *g_fill, *g_frame, *g_clut, *g_update;
static const tg_palette *g_palette;
static void *g_ui_base;
static const tg_host *H;
static flush_fn g_flush;
static clean_fn g_clean;
static invalidate_fn g_invalidate;
static int g_ready, g_surface_reported;
/* name only logs; named is NULL for Original; colors are meaningful for custom */
typedef struct { char name[96]; int custom; const tg_palette *named; tg_palette colors; } theme_choice;
static pthread_mutex_t g_choice_lock = PTHREAD_MUTEX_INITIALIZER;
static theme_choice g_wanted, g_applied;
static tg_palette g_custom;

static const struct { uintptr_t offset; int role; unsigned opacity; } BACKGROUNDS[] = {
    { TG_THEME_STOCK_MENU_BACKGROUND_OFFSET, TG_PAL_CARD, TG_THEME_STOCK_MENU_BACKGROUND_FILL >> 24 },
    { TG_THEME_STOCK_SELECTION_BACKGROUND_OFFSET, TG_PAL_SELECTION, TG_THEME_STOCK_SELECTION_BACKGROUND_OPACITY },
};

static void *required_symbol(const char *name) {
    void *fn = dlsym(RTLD_NEXT, name);
    if (!fn) {
        fprintf(stderr, "themes: %s unavailable\n", name);
        abort();
    }
    return fn;
}

static void *resolve(void **slot, const char *name) {
    void *fn = __atomic_load_n(slot, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = required_symbol(name);
        __atomic_store_n(slot, fn, __ATOMIC_RELEASE);
    }
    return fn;
}

/* A bitmap whose layout is not the expected one keeps DJI's art as decoded, reported once. */
static void unsupported_surface(const char *what) {
    if (!__atomic_exchange_n(&g_surface_reported, 1, __ATOMIC_RELAXED))
        TG_LOG(H, TG_ERROR, "%s: stock art stays unthemed", what);
}

static int stock_bitmap(const bitmap *res) {
    Dl_info info;
    return g_ui_base && dladdr(res, &info) && info.dli_fbase == g_ui_base;
}

static int read_choice(const tg_host *host, theme_choice *choice, int fallback_invalid) {
    const char *keys[TG_PAL_COUNT + 1] = { TG_PALETTE_KEY };
    static const char *const roles[TG_PAL_COUNT] = TG_PALETTE_ROLES;
    char values[TG_PAL_COUNT + 1][96];
    char *out[TG_PAL_COUNT + 1];
    const char *colors[TG_PAL_COUNT];
    for (int i = 0; i < TG_PAL_COUNT; i++) {
        keys[i + 1] = roles[i];
        colors[i] = values[i + 1];
    }
    for (int i = 0; i < TG_PAL_COUNT + 1; i++) out[i] = values[i];
    if (!host->cfg_get_many || host->cfg_get_many(NULL, TG_PAL_COUNT + 1, keys, out, sizeof values[0]) < 0) {
        TG_LOG(host, TG_ERROR, "theme settings unavailable");
        return -1;
    }
    *choice = (theme_choice){0};
    snprintf(choice->name, sizeof choice->name, "%s", values[0]);
    if (!strcmp(values[0], TG_PALETTE_NONE)) return 0;
    if (!strcmp(values[0], TG_PALETTE_CUSTOM)) {
        const char *bad = tg_palette_custom(&choice->colors, colors);
        if (!bad) {
            choice->custom = 1;
            return 0;
        }
        TG_LOG(host, fallback_invalid ? TG_WARN : TG_ERROR, "invalid custom color %s (expected #RRGGBB)", bad);
        if (!fallback_invalid) return -1;
        *choice = (theme_choice){0};
        snprintf(choice->name, sizeof choice->name, "%s", TG_PALETTE_NONE);
        return 0;
    }
    choice->named = tg_palette_named(values[0]);
    if (choice->named) return 0;
    TG_LOG(host, TG_ERROR, "unknown palette %s", values[0]);
    return -1;
}

__attribute__((visibility("default")))
void tg_mod_changed(int what) {
    if (!(what & TG_CHANGED_CONFIG) || !__atomic_load_n(&g_ready, __ATOMIC_ACQUIRE)) return;
    theme_choice choice = {0};
    if (read_choice(H, &choice, 0) < 0) return;
    pthread_mutex_lock(&g_choice_lock);
    g_wanted = choice;
    pthread_mutex_unlock(&g_choice_lock);
}

/* This root callback runs on the UI thread, before drawing. Let the engine drop
 * decoded resources, not raw pointers: their next draw decodes the original art. */
__attribute__((visibility("default")))
int CoreRoot__DoesNeedUpdate(void *root) {
    update_fn fn = (update_fn)resolve(&g_update, "CoreRoot__DoesNeedUpdate");
    if (root && __atomic_load_n(&g_ready, __ATOMIC_ACQUIRE)) {
        pthread_mutex_lock(&g_choice_lock);
        theme_choice choice = g_wanted;
        pthread_mutex_unlock(&g_choice_lock);
        if (choice.custom != g_applied.custom || choice.named != g_applied.named ||
            (choice.custom && memcmp(&choice.colors, &g_custom, sizeof g_custom))) {
            while (g_flush(NULL)) {}
            /* Only this UI thread mutates active colors, with old graphics tasks drained. */
            if (choice.custom) g_custom = choice.colors;
            __atomic_store_n(&g_palette, choice.custom ? &g_custom : choice.named, __ATOMIC_RELEASE);
            int discarded = g_clean();
            g_invalidate(root, (ew_rect){ 0, 0, TG_SCREEN_W, TG_SCREEN_H });
            g_applied = choice;
            TG_LOG(H, TG_INFO, "palette %s applied live (%d cached surfaces discarded)", choice.name, discarded);
        }
    }
    return fn(root);
}

/* Embedded Wizard 11's primitives pack their drawing colors through this PLT call,
 * even where the UI inlines constants. Bitmap pixels do not pass through it.
 * Keep white modulation unchanged: recoloring it would tint full-color pictures. */
__attribute__((visibility("default")))
uint32_t EwPackColor(int r, int g, int b, int a) {
    pack_fn fn = (pack_fn)resolve(&g_pack, "EwPackColor");
    const tg_palette *p = __atomic_load_n(&g_palette, __ATOMIC_ACQUIRE);
    if (p) {
        uint32_t rgb = theme_stock_rgb(p, (uint32_t)r << 16 | (uint32_t)g << 8 | (uint32_t)b);
        r = (rgb >> 16) & 255;
        g = (rgb >> 8) & 255;
        b = rgb & 255;
    }
    return fn(r, g, b, a);
}

/* Unfocused menu rows use a translucent black rectangle instead of the bitmap.
 * Match its opaque selection surface without recoloring black text or pictures. */
__attribute__((visibility("default")))
void EwFillRectangle(void *target, int frame, ew_rect clip, ew_rect area,
                     uint32_t tl, uint32_t tr, uint32_t br, uint32_t bl, int blend) {
    fill_fn fn = (fill_fn)resolve(&g_fill, "EwFillRectangle");
    const tg_palette *p = __atomic_load_n(&g_palette, __ATOMIC_ACQUIRE);
    if (p && tl == TG_THEME_STOCK_SELECTION_FILL && tr == tl && br == tl && bl == tl) {
        uint32_t c = p->color[TG_PAL_SELECTION];
        tl = tr = br = bl = (c & 0xff00ff00u) | (c >> 16 & 255) | (c & 255) << 16;
    }
    fn(target, frame, clip, area, tl, tr, br, bl, blend);
}

/* Built-in art uses the engine's premultiplied BGRA surfaces after decode.
 * Only resources residing in the stock UI library qualify: external JPEGs,
 * video, our popups and other mods' generated atlases never enter this path. */
__attribute__((visibility("default")))
int EwBmpLoadFrame(const bitmap *res, int frame, surface *dst) {
    frame_fn fn = (frame_fn)resolve(&g_frame, "EwBmpLoadFrame");
    int ok = fn(res, frame, dst);
    const tg_palette *p = __atomic_load_n(&g_palette, __ATOMIC_ACQUIRE);
    if (!ok || !p || !stock_bitmap(res) || res->format != 1) return ok;
    if (!dst->pixels || dst->pitch_x != 4 || res->w <= 0 || res->h <= 0 ||
        dst->pitch_y < (int64_t)res->w * 4) {
        unsupported_surface("unsupported surface layout");
        return ok;
    }
    int role = -1;
    unsigned opacity = 0;
    uintptr_t offset = (uintptr_t)res - (uintptr_t)g_ui_base;
    for (size_t i = 0; i < sizeof BACKGROUNDS / sizeof BACKGROUNDS[0]; i++)
        if (offset == BACKGROUNDS[i].offset) {
            role = BACKGROUNDS[i].role;
            opacity = BACKGROUNDS[i].opacity;
            break;
        }
    for (int y = 0; y < res->h; y++) {
        uint32_t *row = (uint32_t *)(dst->pixels + (size_t)y * dst->pitch_y);
        for (int x = 0; x < res->w; x++)
            row[x] = role >= 0 ? theme_background_pixel(p, row[x], role, opacity)
                               : theme_stock_pixel(p, row[x]);
    }
    return ok;
}

__attribute__((visibility("default")))
int EwBmpLoadClut(const bitmap *res, surface *dst) {
    clut_fn fn = (clut_fn)resolve(&g_clut, "EwBmpLoadClut");
    int ok = fn(res, dst);
    const tg_palette *p = __atomic_load_n(&g_palette, __ATOMIC_ACQUIRE);
    if (!ok || !p || !stock_bitmap(res)) return ok;
    if (!dst->clut) {
        unsupported_surface("missing indexed palette");
        return ok;
    }
    for (int i = 0; i < TG_THEME_STOCK_CLUT_ENTRIES; i++)
        dst->clut[i] = theme_stock_pixel(p, dst->clut[i]);
    return ok;
}

__attribute__((visibility("default")))
int tg_mod_init(const tg_host *host) {
    void *pack = dlsym(RTLD_NEXT, "EwPackColor");
    void *fill_rect = dlsym(RTLD_NEXT, "EwFillRectangle");
    void *load_frame = dlsym(RTLD_NEXT, "EwBmpLoadFrame");
    void *load_clut = dlsym(RTLD_NEXT, "EwBmpLoadClut");
    void *update = dlsym(RTLD_NEXT, "CoreRoot__DoesNeedUpdate");
    flush_fn flush = (flush_fn)dlsym(RTLD_NEXT, "EwFlushTasks");
    clean_fn clean = (clean_fn)dlsym(RTLD_NEXT, "EwCleanSurfaceCache");
    invalidate_fn invalidate = (invalidate_fn)dlsym(RTLD_NEXT, "CoreGroup__InvalidateArea");
    Dl_info info;
    void *theme = dlsym(RTLD_NEXT, "DuThemeTheme_GetColor");
    if (!pack || !fill_rect || !load_frame || !load_clut || !update || !flush || !clean ||
        !invalidate || !theme || !dladdr(theme, &info)) {
        TG_LOG(host, TG_ERROR, "stock renderer symbols unavailable");
        return -1;
    }
    theme_choice choice;
    if (read_choice(host, &choice, 1) < 0) return -1;
    __atomic_store_n(&g_pack, pack, __ATOMIC_RELEASE);
    __atomic_store_n(&g_fill, fill_rect, __ATOMIC_RELEASE);
    __atomic_store_n(&g_frame, load_frame, __ATOMIC_RELEASE);
    __atomic_store_n(&g_clut, load_clut, __ATOMIC_RELEASE);
    __atomic_store_n(&g_update, update, __ATOMIC_RELEASE);
    g_flush = flush;
    g_clean = clean;
    g_invalidate = invalidate;
    H = host;
    g_ui_base = info.dli_fbase;
    g_applied = choice;
    pthread_mutex_lock(&g_choice_lock);
    g_wanted = choice;
    pthread_mutex_unlock(&g_choice_lock);
    g_custom = choice.colors;
    __atomic_store_n(&g_palette, choice.custom ? &g_custom : choice.named, __ATOMIC_RELEASE);
    __atomic_store_n(&g_ready, 1, __ATOMIC_RELEASE);
    TG_LOG(host, TG_INFO, "palette %s", choice.name);
    return 0;
}
