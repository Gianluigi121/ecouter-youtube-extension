# Écouter StudyMap API

This optional Cloudflare service shares versioned timing maps and translated
paragraphs between extension users. The extension remains fully usable without
it.

## Data model

- D1 stores job state and deduplication leases.
- R2 stores source-free `BaseMap` timing JSON and translated `TranslationMap`
  JSON.
- Queue messages temporarily contain source paragraphs only while a cache miss
  is translated. Video and audio are never uploaded.

## Deploy

1. Use Node.js 22 or newer and run `npm install` in this directory.
2. Create the D1 database, R2 bucket, translation queue, and dead-letter queue
   named in `wrangler.toml`.
3. Replace the D1 database ID in `wrangler.toml`.
4. Apply the remote migration with `npm run db:migrate:remote`.
5. Store a provider key with `npx wrangler secret put DEEPL_AUTH_KEY`.
6. Run `npm run deploy`.
7. Put the resulting `https://…workers.dev` URL in the extension's `config.js`.

Set `TRANSLATION_PROVIDER = "custom"` to use a different provider. Configure
`TRANSLATION_API_URL` and, optionally, the `TRANSLATION_API_TOKEN` secret. The
custom endpoint receives:

```json
{
  "sourceLanguageCode": "fr",
  "targetLanguageCode": "en",
  "contents": ["Premier paragraphe", "Deuxième paragraphe"]
}
```

It must return `{"translations":[{"translatedText":"…"}]}` or an array of
translation strings in the `translations` property.

For a public release, add Cloudflare rate limiting and a daily provider budget
before enabling the service in the distributed extension.
