# Unslop polish (saved Nov 28 2026, apply with the next update)

From an Unslop audit (heydamir/unslop). Light slop, polish only. Apply to the web app and the native iPhone app (hello-david/medmed) together, then update the overview.

- Month grid: logged doses become quiet chips (`.dot` background `var(--well)`, text `var(--muted)`). Today's row keeps the green (`.mrow.today .dot`). Missed doses get a filled red ring (`.ring.bad` 2px border, background `color-mix(in srgb, var(--bad) 16%, transparent)`).
- Titles: `h1` and `.brand`, `.nm2 b` from weight 700 to 500.
- Dose name "Late Morning" becomes "Late morning" (SLOTS and the "Late AM" replace on the add-med slots).
- Capsule icons: drop the white shine (`::after` on `.med i`, `.sl .medn i`, `.rxrow .sq`, `.nm2 .big`). Keep one colour per medication.
