# Recordings from a phone

Put session recordings saved by the demo's **Save recording** button here
(`matar-recording-*.json`). `pnpm test` then replays each one
(tests/replay/replay.test.ts), and `pnpm replay tests/recordings/<file>` prints
what happened in it.

A recording holds no image: tag corners, poses, the phone's turn rate, the
browser's user-agent string, the camera's name and the page's URL flags. Look
at those strings before committing one.

- `matar-recording-20261113-080939.json`: Android, Chrome 157, two quick pans
  at an automatic 10 ms exposure (docs/DEVICE-TESTS.md, 2026-11-13): 1599
  frames, 1158 with a pose; tags lost to blur in the middle of each swing.
