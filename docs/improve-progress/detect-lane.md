# Detect lane

Branch `feat/detect-roi-quickpan` from f354bf7. Captured the clean main
measurements in [the baseline](detect-lane-baseline.md). No phone images
are available. Opt-in ROI passed the tracker and synthetic tests (200 seeded
views, 0.031 / 0.133 px clean / noisy RMS). Opt-in quickPan recovered three
blurred frames within 0.41 mm and 0.04° without C10 trust. Wrong frame,
blank, gap, residual and jump tests passed. Worker 27.71 kB. Next, finish
the full suite, e2e and before/after timings.
