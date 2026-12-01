# Usenet Streaming

Usenet streamer with a web UI and a Stremio addon: NZB -> NNTP (pipelined, multi-connection) -> yEnc / archive parsing -> HTTP Range.
Core extracted/adapted from AIOStreams' built-in engine (see NOTICE).

    docker compose up -d --build
    docker compose logs mystreamer      # shows your access key and the UI link

1. Open `http://HOST:8787/?key=KEY`, go to **Setup**, add your Usenet provider and indexer(s), press Test on each.
2. Copy the addon link from Setup and add it in Stremio. Stremio needs https for remote servers,
   so put the container behind your reverse proxy (set `BASE_URL` if the proxy hides the public address).

Settings live in the `data` volume (`/data/config.json`, also the segment cache). Keep the access key private: the addon link contains it.

## Supported
- Plain video NZBs (`.mkv`, `.mp4`, `.m4v`, `.avi`, `.ts`, `.webm`, `.mov`, `.m2ts`).
- Stored RAR/7z archive NZBs streamed by random access (no full extract-to-disk). The archive is parsed, the main inner video is located, and byte ranges are served on demand.
- Newznab indexers (NZBHydra2, Prowlarr and most direct indexers).
- Multiple NNTP providers with backup/failover.
- HTTP Range playback, Stremio addon endpoints, and Setup/Test UI.

## Limitations / not yet
- Compressed/solid/unsupported archive layouts may be unstreamable; random-access streaming works best for stored archives.
- PAR2 repair and filename recovery for heavily obfuscated posts are not implemented.
- Dead-release blocklist and pre-checking releases before listing them are not implemented.
- First open of an archive release may take longer while headers/fragments are parsed and initial segments are fetched.

## Test
    npm install --nodedir=/usr   # only if node-gyp can't download headers
    npx tsc && node test/e2e.mjs # fake NNTP server and fake indexer; checks byte-exact ranges, Setup API, addon routes
