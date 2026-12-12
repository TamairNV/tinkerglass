/* SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef TG_PALETTE_H
#define TG_PALETTE_H

#include <stdint.h>
#include <string.h>
#include "tg_palette_contract.h"

/* Straight-alpha 0xAARRGGBB per role; warning, error and status colors stay independent. */
typedef struct { uint32_t color[TG_PAL_COUNT]; } tg_palette;

/* The named palette, or NULL for TG_PALETTE_NONE, TG_PALETTE_CUSTOM and anything unknown: the
 * caller keeps the UI's own colors (or parses the custom ones). */
static inline const tg_palette *tg_palette_named(const char *name) {
    static const char *const names[TG_PALETTE_COUNT] = TG_PALETTE_NAMES;
    static const tg_palette palettes[TG_PALETTE_COUNT] = TG_PALETTES;
    if (name)
        for (int i = 0; i < TG_PALETTE_COUNT; i++)
            if (!strcmp(name, names[i])) return &palettes[i];
    return NULL;
}

/* The custom palette from one "#RRGGBB" value per role, in role order: the built-in palette
 * with each role's RGB replaced, so its opacity (translucent dividers) stays. NULL, or the
 * key of the first role whose value is not a complete "#RRGGBB". */
static inline const char *tg_palette_custom(tg_palette *out, const char *const *rgb) {
    static const char *const keys[TG_PAL_COUNT] = TG_PALETTE_ROLES;
    *out = (tg_palette){ .color = TG_PALETTE_BUILTIN };
    for (int i = 0; i < TG_PAL_COUNT; i++) {
        const char *v = rgb[i];
        if (!v || strlen(v) != 7 || v[0] != '#') return keys[i];
        uint32_t x = 0;
        for (int j = 1; j < 7; j++) {
            unsigned char c = (unsigned char)v[j];
            int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 :
                    c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
            if (d < 0) return keys[i];
            x = x << 4 | (unsigned)d;
        }
        out->color[i] = (out->color[i] & 0xff000000u) | x;
    }
    return NULL;
}

#endif
