import { useEffect, useRef, useState } from 'react';
import { Box, Button, Card, CardContent, Stack, TextField, Typography } from '@mui/material';
import { apiClient, withKey, type LiveStream, type SearchHit, type SessionInfo } from '../api/client';

type Mode = 'search' | 'nzb';

interface Playing {
  /** Stream URL as served (already includes the access key). */
  url: string;
  /** Absolute URL for VLC / clipboard. */
  absUrl: string;
  filename: string;
  size: number;
}

const sectionSx = {
  fontSize: '0.74rem',
  textTransform: 'uppercase',
  letterSpacing: '0.09em',
  color: 'text.secondary',
  mb: 1.5,
  fontWeight: 700,
} as const;

export default function Watch({
  playTarget,
  clearPlayTarget,
}: {
  playTarget: LiveStream | null;
  clearPlayTarget: () => void;
}) {
  const [mode, setMode] = useState<Mode>('search');
  const [q, setQ] = useState('');
  const [nzb, setNzb] = useState('');
  const [results, setResults] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [msg, setMsg] = useState('');
  const [playing, setPlaying] = useState<Playing | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const openStreamUrl = (url: string, filename: string, size: number) => {
    const keyed = withKey(url);
    const absUrl = window.location.origin + keyed;
    setPlaying({ url: keyed, absUrl, filename, size });
    if (videoRef.current) {
      videoRef.current.src = keyed;
      void videoRef.current.play().catch(() => undefined);
    }
  };

  // "Play" pressed on the Dashboard live-streams list: re-open that stream.
  useEffect(() => {
    if (!playTarget) return;
    openStreamUrl(
      `/stream/${playTarget.nzbHash}/${encodeURIComponent(playTarget.filename ?? '')}`,
      playTarget.filename ?? '',
      playTarget.size
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playTarget]);

  useEffect(() => () => clearPlayTarget(), [clearPlayTarget]);

  const runSearch = async () => {
    setSearching(true);
    setMsg('');
    setResults([]);
    try {
      const list = await apiClient.search(q);
      setResults(list);
      if (!list.length) setMsg('No Usenet results. Try fewer words or a different quality tag.');
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setSearching(false);
    }
  };

  const playNzb = async (nzbUrl: string) => {
    setMsg('Opening release…');
    try {
      const info: SessionInfo = await apiClient.add(nzbUrl);
      openStreamUrl(info.url, info.filename, info.size);
      setMsg('');
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  return (
    <Stack spacing={3}>
      <Card>
        <CardContent>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 0.5, p: 0.5, mb: 1.25, bgcolor: 'action.hover', borderRadius: 2 }}>
            <Button
              variant={mode === 'search' ? 'contained' : 'text'}
              sx={mode === 'search' ? { bgcolor: 'primary.main', color: '#0b1020' } : { color: 'text.primary' }}
              onClick={() => setMode('search')}
            >
              Search
            </Button>
            <Button
              variant={mode === 'nzb' ? 'contained' : 'text'}
              sx={mode === 'nzb' ? { bgcolor: 'primary.main', color: '#0b1020' } : { color: 'text.primary' }}
              onClick={() => setMode('nzb')}
            >
              NZB link
            </Button>
          </Box>

          {mode === 'search' ? (
            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 1 }}>
              <TextField
                fullWidth
                size="small"
                placeholder="Show or movie, e.g. Frieren S01E05 1080p"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void runSearch(); }}
              />
              <Button
                variant="contained"
                sx={{ bgcolor: 'primary.main', color: '#0b1020' }}
                onClick={() => void runSearch()}
                disabled={searching}
              >
                {searching ? 'Searching…' : 'Search'}
              </Button>
            </Box>
          ) : (
            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 1 }}>
              <TextField
                fullWidth
                size="small"
                type="url"
                placeholder="https://…/release.nzb"
                value={nzb}
                onChange={(e) => setNzb(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && nzb) void playNzb(nzb); }}
              />
              <Button
                variant="contained"
                sx={{ bgcolor: 'primary.main', color: '#0b1020' }}
                onClick={() => { if (nzb) void playNzb(nzb); }}
              >
                Play
              </Button>
            </Box>
          )}
        </CardContent>
      </Card>

      <Box id="player">
        <Card>
          <CardContent sx={{ p: 1.5 }}>
            <Box
              component="video"
              ref={videoRef}
              controls
              playsInline
              sx={{ display: 'block', width: '100%', aspectRatio: '16/9', bgcolor: 'black', borderRadius: 2 }}
            />
            {playing ? (
              <Box sx={{ mt: 1 }}>
                <Typography fontWeight={650}>{playing.filename}</Typography>
                <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1, mt: 1 }}>
                  <Button href={`vlc://${playing.absUrl}`} sx={{ color: 'primary.main' }}>Open in VLC</Button>
                  <Button onClick={() => void navigator.clipboard.writeText(playing.absUrl).catch(() => undefined)}>Copy link</Button>
                </Box>
              </Box>
            ) : (
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>Pick something to watch.</Typography>
            )}
            <Typography variant="body2" sx={{ mt: 1, color: 'text.secondary' }}>
              Browsers play H.264 and AAC. For HEVC, Dolby audio or subtitles, open it in VLC.
            </Typography>
          </CardContent>
        </Card>
      </Box>

      <Box>
        <Typography variant="h2" sx={sectionSx}>Results</Typography>
        {results.map((r) => (
          <Box key={r.nzb} sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, py: 1.25, borderBottom: 1, borderColor: 'divider' }}>
            <Box>
              <Typography fontWeight={650}>{r.title}</Typography>
              <Typography variant="body2" color="text.secondary">{r.indexer} · {(r.size / 1024 / 1024).toFixed(0)} MB</Typography>
            </Box>
            <Button variant="contained" sx={{ bgcolor: 'primary.main', color: '#0b1020' }} onClick={() => void playNzb(r.nzb)}>
              Play
            </Button>
          </Box>
        ))}
      </Box>

      {msg && <Typography color={msg.includes('…') ? 'text.secondary' : 'error'}>{msg}</Typography>}
    </Stack>
  );
}
