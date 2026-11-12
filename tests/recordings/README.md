# Recordings from a phone

Put session recordings saved by the demo's **Save recording** button here
(`matar-recording-*.json`). `pnpm test` then replays each one
(tests/replay/replay.test.ts), and `pnpm replay tests/recordings/<file>` prints
what happened in it.

A recording holds no image: tag corners, poses, the phone's turn rate, the
browser's user-agent string, the camera's name and the page's URL flags. Look
at those strings before committing one.
