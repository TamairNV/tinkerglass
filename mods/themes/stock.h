/* SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef THEME_STOCK_H
#define THEME_STOCK_H

#include "tg_palette.h"
#include "gen/tg_themes_contract.h"

/* DJI's stock colors and the palette role each takes. NULL palettes below keep the original. */
static const struct { uint32_t rgb; int role; } THEME_STOCK[] = {
    { TG_THEME_STOCK_ACCENT, TG_PAL_ACCENT },
    { TG_THEME_STOCK_BACKGROUND, TG_PAL_CARD },
    { TG_THEME_STOCK_DIALOG, TG_PAL_RAIL },
    { TG_THEME_STOCK_SURFACE, TG_PAL_TILE },
    { TG_THEME_STOCK_MUTED, TG_PAL_MUTED },
    { TG_THEME_STOCK_TOOLBAR, TG_PAL_CHIP },
    { TG_THEME_STOCK_RCNORMAL, TG_PAL_RAIL_ROW },
    { TG_THEME_STOCK_RCFOCUS, TG_PAL_SELECTION },
};

static inline uint32_t theme_stock_rgb(const tg_palette *p, uint32_t rgb) {
    if (!p) return rgb;
    for (size_t i = 0; i < sizeof THEME_STOCK / sizeof THEME_STOCK[0]; i++)
        if (rgb == THEME_STOCK[i].rgb) return p->color[THEME_STOCK[i].role] & 0xffffffu;
    return rgb;
}

static inline uint32_t theme_premul(uint32_t rgb, unsigned alpha) {
    unsigned scale = alpha + 1;
    return alpha << 24 | (((rgb >> 16) & 255) * scale >> 8) << 16 |
           (((rgb >> 8) & 255) * scale >> 8) << 8 | ((rgb & 255) * scale >> 8);
}

static inline uint32_t theme_stock_pixel(const tg_palette *p, uint32_t pixel) {
    unsigned alpha = pixel >> 24;
    if (!p || !alpha || !(pixel & 0xffffffu)) return pixel;
    for (size_t i = 0; i < sizeof THEME_STOCK / sizeof THEME_STOCK[0]; i++) {
        if (pixel == theme_premul(THEME_STOCK[i].rgb, alpha))
            return theme_premul(p->color[THEME_STOCK[i].role], alpha);
    }
    return pixel;
}

static inline int theme_brightness(uint32_t pixel) {
    unsigned alpha = pixel >> 24;
    return (((pixel >> 16 & 255) + (pixel >> 8 & 255) + (pixel & 255)) * 255 + alpha / 2) / alpha;
}

static inline uint32_t theme_background_pixel(const tg_palette *p, uint32_t pixel,
                                             int role, unsigned opacity) {
    if (!p || !(pixel >> 24)) return pixel;
    uint32_t rgb = p->color[role];
    if (role == TG_PAL_CARD) {
        /* The rounded panel bitmap contains both fill and stroke. Recover their
         * mix before recoloring, rather than flattening the stroke into the fill. */
        int base = theme_brightness(TG_THEME_STOCK_MENU_BACKGROUND_FILL);
        int edge = theme_brightness(TG_THEME_STOCK_MENU_BACKGROUND_BORDER);
        int weight = (theme_brightness(pixel) - base) * 255 / (edge - base);
        if (weight < 0) weight = 0;
        if (weight > 255) weight = 255;
        rgb = 0;
        for (int sh = 0; sh < 24; sh += 8) {
            unsigned a = p->color[TG_PAL_CARD] >> sh & 255;
            unsigned b = p->color[TG_PAL_CARD_EDGE] >> sh & 255;
            rgb |= ((a * (255 - weight) + b * weight + 127) / 255) << sh;
        }
        opacity += ((TG_THEME_STOCK_MENU_BACKGROUND_BORDER >> 24) - opacity) * weight / 255;
    }
    unsigned alpha = ((pixel >> 24) * 255 + opacity / 2) / opacity;
    return theme_premul(rgb, alpha > 255 ? 255 : alpha);
}

#endif
