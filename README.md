# PrismRay Studios Website

Single-page cinematic site for PrismRay Studios. Everything (HTML, CSS, JS) lives in `index.html`; the scroll-scrubbed background video is `prismray-bg.mp4`.

- No build step, no dependencies. Open `index.html` or deploy the folder as static files.
- `prismray-bg.mp4` is encoded all-keyframe (`ffmpeg -c:v libx264 -g 1 -crf 23 -movflags +faststart -an`) so scroll scrubbing is smooth in both directions.
- Desktop: the video scrubs with scroll. Mobile (< 768px): it loops slowly at 0.3x. Reduced-motion: video hidden, nebula fallback shown.
