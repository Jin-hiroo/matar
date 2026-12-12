# Detect lane

Branch `feat/detect-roi-quickpan` from f354bf7. Captured the clean main
measurements in [the baseline](detect-lane-baseline.md). No phone images
are available. Opt-in ROI passed the tracker and synthetic tests (200 seeded
views, 0.031 / 0.133 px clean / noisy RMS), typecheck and size. Next, use the
same projections and edge profiles for blur, then rerun the baseline.
