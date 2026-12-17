# Equator landing page

Static landing page for Equator: peer-to-peer exchange and credit, priced by the Hyperliquid order book.

## Layout

- `public/index.html` is the whole page: markup, styles and script in one file. No build step.
- `public/favicon.svg`, `public/og.jpg`, `public/robots.txt` are the only other assets.

## Deploy (Render static site)

- Build command: none
- Publish directory: `public`
- Branch: `main`, auto-deploy on push

## Early-access form

Both forms post JSON to the URL in the `data-signup` attribute on the root element in `public/index.html`:

```html
<div class="eq" data-eq="root" id="top" data-signup="https://your-endpoint.example/signup">
```

Request body: `{ "email": "...", "company": "", "source": "landing" }`. `company` is a hidden honeypot field and should be empty for real visitors. Any 2xx response shows the confirmation; anything else shows a retry message.

While `data-signup` is empty the form validates the address and then tells the visitor that sign-ups are not open yet. It never claims an address was saved.

## The hero

The moving sea is one WebGL fragment shader (see `_frag()` in the script). If WebGL is unavailable the page falls back to a CSS version of the same scene. Motion is disabled under `prefers-reduced-motion`.
