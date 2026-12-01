# Under development 

Usenet streamer with a web UI and a Stremio addon: NZB -> NNTP (pipelined, multi-connection) -> yEnc -> HTTP Range.
Core extracted from AIOStreams' built-in engine (see NOTICE).

    docker compose up -d --build
    docker compose logs mystreamer      # shows your access key and the UI link

1. Open `http://HOST:8787/?key=KEY`, go to **Setup**, add your Usenet provider and indexer(s), press Test on each.
2. Copy the addon link from Setup and add it in Stremio. Stremio needs https for remote servers,
   so put the container behind your reverse proxy (set `BASE_URL` if the proxy hides the public address).

Settings live in the `data` volume (`/data/config.json`, also the segment cache). Keep the access key private: the addon link contains it.

## Supported
Releases with a plain .mkv/.mp4/.avi. Newznab indexers (NZBHydra2, Prowlarr and most direct indexers). Several providers with backup failover.

## Not yet (AIOStreams has these under `pool/archive`, `pool/inspect`, `par2`)
Stored-RAR/7z streaming, PAR2 filename recovery for obfuscated posts, dead-release blocklist, pre-checking releases before listing them.

## Test
    npm install --nodedir=/usr   # only if node-gyp can't download headers
    npx tsc && node test/e2e.mjs # fake NNTP server and fake indexer; checks byte-exact ranges, Setup API, addon routes
