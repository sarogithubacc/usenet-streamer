import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  IconButton,
  LinearProgress,
  List,
  ListItem,
  ListItemText,
  Snackbar,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined';
import { apiClient, type ActivityRange, type ActivityResponse, type Stats } from '../api/client';
import LiveThroughput from '../components/LiveThroughput';

const MB = 1024 * 1024;
const GB = 1024 ** 3;

function fmtSpeed(bps: number): string {
  if (bps > MB) return `${(bps / MB).toFixed(2)} MB/s`;
  if (bps > 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function fmtBytes(b: number): string {
  if (b >= GB) return `${(b / GB).toFixed(2)} GB`;
  if (b >= MB) return `${(b / MB).toFixed(0)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${b} B`;
}

function fmtPct(ratio: number, digits = 0): string {
  return `${(ratio * 100).toFixed(digits)}%`;
}

/** Seconds → compact "2d 3h" / "3h 12m" / "5m" / "12s". */
function fmtUptime(sec: number): string {
  if (sec >= 86_400) return `${Math.floor(sec / 86_400)}d ${Math.floor((sec % 86_400) / 3600)}h`;
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  if (sec >= 60) return `${Math.floor(sec / 60)}m`;
  return `${Math.round(sec)}s`;
}

function fmtOpen(openedAt: number): string {
  return fmtUptime(Math.max(0, (Date.now() - openedAt) / 1000));
}

/** Activity timestamps: compact and relative, refreshed by the 2s poll. */
function fmtAgo(at: number): string {
  const sec = Math.max(0, (Date.now() - at) / 1000);
  if (sec < 45) return 'now';
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86_400) return `${Math.round(sec / 3600)}h`;
  return `${Math.round(sec / 86_400)}d`;
}

/** Compact AIOStreams-style stat card. */
function Stat({
  label,
  value,
  hint,
  intent,
}: {
  label: string;
  value: string | number;
  hint?: string;
  intent?: 'ok' | 'warn' | 'err';
}) {
  const color =
    intent === 'ok' ? 'secondary.main' : intent === 'warn' ? 'warning.main' : intent === 'err' ? 'error.main' : 'text.primary';
  return (
    <Card sx={{ p: 0 }}>
      <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
        <Typography variant="overline" color="text.secondary" className="section-label" sx={{ mb: 0.25 }}>
          {label}
        </Typography>
        <Typography variant="h3" component="div" sx={{ color, fontVariantNumeric: 'tabular-nums' }}>
          {value}
        </Typography>
        {hint && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>{hint}</Typography>}
      </CardContent>
    </Card>
  );
}

/** Small label/value pair (AIOStreams usenet-card metric). */
function Metric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography
        component="dt"
        sx={{ fontSize: '0.6rem', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'text.secondary', fontWeight: 700, lineHeight: 1.2 }}
        noWrap
      >
        {label}
      </Typography>
      <Typography component="dd" sx={{ m: 0, fontSize: '0.82rem', fontWeight: 600, fontVariantNumeric: 'tabular-nums', lineHeight: 1.35 }} noWrap>
        {value}
      </Typography>
    </Box>
  );
}

function CardHead({ title, aside }: { title: string; aside?: ReactNode }) {
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline', justifyContent: 'space-between', mb: 0.75 }}>
      <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{title}</Typography>
      {aside != null && <Typography variant="caption" color="text.secondary" noWrap>{aside}</Typography>}
    </Stack>
  );
}

/** Label + big reading + optional thin ratio bar (AIOStreams system-card). */
function Reading({
  label,
  value,
  hint,
  ratio,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  ratio?: number;
}) {
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography variant="overline" sx={{ fontSize: '0.6rem', color: 'text.secondary', display: 'block' }}>{label}</Typography>
      <Typography sx={{ fontSize: '0.95rem', fontWeight: 650, fontVariantNumeric: 'tabular-nums', lineHeight: 1.3 }} noWrap>
        {value}
      </Typography>
      {ratio != null && (
        <LinearProgress
          variant="determinate"
          value={Math.max(0, Math.min(100, ratio * 100))}
          sx={{ height: 3, borderRadius: 99, mt: 0.4, bgcolor: 'divider' }}
        />
      )}
      {hint && (
        <Typography color="text.secondary" sx={{ display: 'block', fontSize: '0.66rem', lineHeight: 1.3, mt: 0.25 }} noWrap>
          {hint}
        </Typography>
      )}
    </Box>
  );
}

export default function Dashboard({
  stats,
  error,
}: {
  stats: Stats | null;
  error: string | null;
}) {
  const [range, setRange] = useState<ActivityRange>('24h');
  const [activity, setActivity] = useState<ActivityResponse | null>(null);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [activityLoading, setActivityLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [hideOpen, setHideOpen] = useState(false);
  const [hiding, setHiding] = useState(false);
  const [toast, setToast] = useState<{
    msg: string;
    severity: 'success' | 'error';
    undo?: boolean;
  } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setActivity(null);
    setActivityLoading(true);
    setActivityError(null);
    const load = () => {
      apiClient
        .activity(range)
        .then((next) => {
          if (cancelled) return;
          setActivity(next);
          setActivityError(null);
        })
        .catch((e: Error) => {
          if (!cancelled) setActivityError(e.message);
        })
        .finally(() => {
          if (!cancelled) setActivityLoading(false);
        });
    };
    void load();
    const t = window.setInterval(() => {
      if (!document.hidden) load();
    }, 5000);
    const onVisible = () => {
      if (!document.hidden) load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [range, reload]);

  // A filter change should always start at the newest entry.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [range]);

  const hideLogs = async () => {
    setHiding(true);
    try {
      await apiClient.hideActivity();
      setHideOpen(false);
      setToast({
        msg: 'History hidden · entries kept for 10 days for debugging',
        severity: 'success',
        undo: true,
      });
      setReload((n) => n + 1);
    } catch (e) {
      setToast({ msg: `Could not hide history: ${(e as Error).message}`, severity: 'error' });
    } finally {
      setHiding(false);
    }
  };

  const undoHide = async () => {
    try {
      await apiClient.unhideActivity();
      setToast({ msg: 'History restored', severity: 'success' });
      setReload((n) => n + 1);
    } catch (e) {
      setToast({ msg: `Could not restore history: ${(e as Error).message}`, severity: 'error' });
    }
  };

  if (error) return <Alert severity="error" sx={{ py: 0 }}>Live stats unavailable: {error}</Alert>;
  if (!stats || !stats.tiles) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
        <CircularProgress size={24} />
      </Box>
    );
  }

  const { tiles, streams, sessions, providers, cache, pool, totals, system, version, bandwidth, providersConfigured } = stats;
  const lastMinuteBps = (tiles.bytesLastMinute || 0) / 60;
  const cacheQueries = cache.hits + cache.misses;
  const memRatio = system.memory.total > 0 ? system.memory.used / system.memory.total : 0;
  const cpuRatio = system.cpu.systemPercent / 100;

  return (
    <>
      <Stack spacing={1.5}>
      {!providersConfigured && (
        <Alert severity="info" sx={{ py: 0 }}>
          No Usenet provider is configured yet. Open <b>Setup</b> to add one.
        </Alert>
      )}

      {/* Live network tiles */}
      <Box>
        <Typography variant="overline" className="section-label" sx={{ px: 0.5 }}>Live network</Typography>
        <Box className="grid-2">
          <Stat label="Active streams" value={tiles.activeStreams} hint="read streams serving" />
          <Stat label="Current speed" value={fmtSpeed(tiles.currentBytesPerSec)} hint="downloading now" intent={tiles.currentBytesPerSec > 0 ? 'ok' : undefined} />
          <Stat label="Peak speed" value={fmtSpeed(tiles.peakBytesPerSec)} hint="highest observed" />
          <Stat label="Last minute" value={fmtSpeed(lastMinuteBps)} hint="avg, trailing 60s" />
        </Box>
      </Box>

      <Card>
        <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
          <Stack direction="row" spacing={1.5} sx={{ flexWrap: 'wrap', color: 'text.secondary', fontSize: '0.72rem' }}>
            <Box><b>{tiles.articlesLastMinute}</b> articles/60s</Box>
            <Box sx={{ color: tiles.errorsLastMinute ? 'error.main' : 'text.secondary' }}><b>{tiles.errorsLastMinute}</b> errors/60s</Box>
            <Box><b>{fmtBytes(tiles.bytesLastMinute)}</b> downloaded/60s</Box>
          </Stack>
        </CardContent>
      </Card>

      <LiveThroughput currentBytesPerSec={tiles.currentBytesPerSec} />

      {/* Usenet activity (AIOStreams usenet-card) */}
      <Card>
        <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
          <CardHead
            title="Usenet activity"
            aside={`${pool.providerCount} ${pool.providerCount === 1 ? 'provider' : 'providers'}`}
          />
          <Box sx={{ mb: 1 }}>
            <Typography sx={{ fontSize: '1.375rem', fontWeight: 700, lineHeight: 1.15, fontVariantNumeric: 'tabular-nums' }}>
              {fmtSpeed(tiles.currentBytesPerSec)}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              peak {fmtSpeed(tiles.peakBytesPerSec)} · {totals.streamsOpened} stream{totals.streamsOpened === 1 ? '' : 's'} opened
            </Typography>
          </Box>

          <Box className="grid-3">
            <Metric label="Streams" value={tiles.activeStreams} />
            <Metric label="Articles/min" value={tiles.articlesLastMinute} />
            <Metric label="Cache hits" value={cacheQueries > 0 ? fmtPct(cache.hitRate) : '—'} />
          </Box>

          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1, fontVariantNumeric: 'tabular-nums' }}>
            {pool.globalDownloadsInUse} / {pool.globalDownloadMax || 0} concurrent downloads
            {pool.globalDownloadsOnWire > 0 ? ` · ${pool.globalDownloadsOnWire} on wire` : ''}
            {pool.globalDownloadsWaiting > 0 ? ` · ${pool.globalDownloadsWaiting} queued` : ''}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25, fontVariantNumeric: 'tabular-nums' }}>
            Cache {fmtBytes(cache.diskBytes)} on disk · {cache.diskCount} entries · {fmtBytes(cache.arenaBytes ?? 0)} RAM
          </Typography>
          {tiles.errorsLastMinute > 0 && (
            <Typography variant="caption" sx={{ display: 'block', mt: 0.5, color: 'warning.main' }}>
              {tiles.errorsLastMinute} article{tiles.errorsLastMinute === 1 ? '' : 's'} failed in the last minute
            </Typography>
          )}
        </CardContent>
      </Card>

      {/* Active streams */}
      <Box>
        <CardHead title="Active streams" aside={`${streams.length} ${streams.length === 1 ? 'stream' : 'streams'}`} />
        {streams.length === 0 ? (
          <Card><CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
            <Typography variant="body2" color="text.secondary">Nothing is playing right now.</Typography>
          </CardContent></Card>
        ) : (
          <Card>
            <List dense disablePadding>
              {streams.map((s, i) => {
                const pct = s.size > 0 ? Math.min(100, (s.bytesServed / s.size) * 100) : 0;
                return (
                  <ListItem key={s.id} divider={i < streams.length - 1} sx={{ px: 1.25, py: 1, display: 'block' }}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 0.5 }}>
                      <Chip size="small" label="Usenet" color="primary" variant="outlined" />
                      <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0, fontWeight: 600 }}>{s.filename || 'Stream'}</Typography>
                      <Typography variant="caption" sx={{ fontVariantNumeric: 'tabular-nums', color: 'text.secondary' }}>{fmtSpeed(s.bytesPerSec)}</Typography>
                    </Stack>
                    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'baseline', mb: 0.5 }}>
                      <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                        {fmtBytes(s.bytesServed)}{s.size > 0 ? ` / ${fmtBytes(s.size)}` : ''}
                      </Typography>
                      <Typography variant="caption" color="text.secondary" sx={{ ml: 'auto', fontVariantNumeric: 'tabular-nums' }}>
                        {s.size > 0 ? `${pct.toFixed(1)}% · ` : ''}{fmtOpen(s.openedAt)}
                      </Typography>
                    </Stack>
                    <LinearProgress variant="determinate" value={Math.max(0, Math.min(100, pct))} sx={{ height: 4, borderRadius: 99 }} />
                  </ListItem>
                );
              })}
            </List>
          </Card>
        )}
      </Box>

      {/* Bandwidth (persisted daily rollups; calendar month, not "since start") */}
      <Card>
        <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
          <CardHead title="Bandwidth" aside="this month" />
          <Typography sx={{ fontSize: '1.375rem', fontWeight: 700, lineHeight: 1.15, fontVariantNumeric: 'tabular-nums' }}>
            {fmtBytes(bandwidth.month.downloaded)}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            downloaded from Usenet · {fmtBytes(bandwidth.month.served)} served to players
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25, fontVariantNumeric: 'tabular-nums' }}>
            Today {fmtBytes(bandwidth.today.downloaded)} · 7d {fmtBytes(bandwidth.last7.downloaded)} · 30d {fmtBytes(bandwidth.last30.downloaded)}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25, fontVariantNumeric: 'tabular-nums' }}>
            Since start {fmtBytes(totals.bytesDownloaded)} · {fmtBytes(tiles.bytesLastMinute)} last minute
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
            Daily totals tracked since {bandwidth.trackedSince ?? 'the next snapshot'}
          </Typography>
        </CardContent>
      </Card>

      {/* System + version (AIOStreams system-card) */}
      <Card>
        <CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
          <CardHead title="System" aside={`up ${fmtUptime(system.process.uptimeSec)}`} />
          <Box className="grid-2" sx={{ rowGap: 1 }}>
            <Reading
              label="CPU"
              value={`${system.cpu.systemPercent.toFixed(0)}%`}
              hint={`${system.cpu.processPercent.toFixed(0)}% this process · ${system.cpu.cores} cores`}
              ratio={cpuRatio}
            />
            <Reading
              label="Memory"
              value={`${fmtBytes(system.memory.used)} / ${fmtBytes(system.memory.total)}`}
              hint={`${fmtPct(memRatio)} used · ${fmtBytes(system.memory.free)} free`}
              ratio={memRatio}
            />
            <Reading
              label="Process memory"
              value={fmtBytes(system.process.rss)}
              hint={`${fmtBytes(system.process.heapUsed)} of ${fmtBytes(system.process.heapTotal)} heap`}
            />
            <Reading
              label="Load average"
              value={`${system.cpu.load1.toFixed(2)} · ${system.cpu.load5.toFixed(2)}`}
              hint={`15m ${system.cpu.load15.toFixed(2)}`}
            />
          </Box>
          <Divider sx={{ my: 1 }} />
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', fontVariantNumeric: 'tabular-nums' }} noWrap>
            v{version.app} · Node {version.node} · {version.platform}/{version.arch} · pid {system.process.pid}
          </Typography>
        </CardContent>
      </Card>

      {/* Activity: scrollable, filterable, hideable */}
      <Box>
        <Card>
          <Stack
            direction="row"
            spacing={0.75}
            sx={{
              alignItems: 'center',
              px: 1.25,
              py: 0.75,
              borderBottom: '1px solid',
              borderColor: 'divider',
              minHeight: 44,
            }}
          >
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>Activity</Typography>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
            >
              {activity
                ? `${activity.counts[range].toLocaleString()}${activity.truncated ? '+' : ''} ${
                    activity.counts[range] === 1 ? 'event' : 'events'
                  }`
                : '—'}
            </Typography>
            <Box sx={{ flex: 1 }} />
            <ToggleButtonGroup
              size="small"
              exclusive
              value={range}
              onChange={(_, next: ActivityRange | null) => {
                if (next) setRange(next);
              }}
              aria-label="Activity time range"
              sx={{
                '& .MuiToggleButton-root': {
                  px: 1.1,
                  py: 0.35,
                  minHeight: 36,
                  minWidth: 44,
                  fontSize: '0.7rem',
                  fontWeight: 700,
                  textTransform: 'none',
                  lineHeight: 1.2,
                },
              }}
            >
              <ToggleButton value="24h" aria-label="Last 24 hours">24h</ToggleButton>
              <ToggleButton value="10d" aria-label="Last 10 days">10d</ToggleButton>
            </ToggleButtonGroup>
            <Tooltip title="Hide activity history">
              <span>
                <IconButton
                  size="small"
                  aria-label="Hide activity history"
                  onClick={() => setHideOpen(true)}
                  disabled={!activity || activity.counts[range] === 0}
                  sx={{ width: 36, height: 36 }}
                >
                  <VisibilityOffOutlinedIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>

          {activityLoading && <LinearProgress sx={{ height: 2 }} />}

          {activityError ? (
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', px: 1.25, py: 1.5 }}>
              <Typography variant="body2" color="error" sx={{ flex: 1, minWidth: 0 }}>
                Activity unavailable: {activityError}
              </Typography>
              <Button size="small" onClick={() => setReload((n) => n + 1)}>Retry</Button>
            </Stack>
          ) : activityLoading && !activity ? (
            <Box sx={{ px: 1.25, py: 3, textAlign: 'center' }}>
              <Typography variant="body2" color="text.secondary">Loading activity…</Typography>
            </Box>
          ) : !activity || activity.entries.length === 0 ? (
            <Box sx={{ px: 1.25, py: 3, textAlign: 'center' }}>
              <Typography variant="body2" color="text.secondary">
                {activity?.hidden
                  ? 'History is hidden.'
                  : range === '24h'
                    ? 'No activity in the last 24 hours.'
                    : 'No activity in the last 10 days.'}
              </Typography>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                {activity?.hidden
                  ? 'New activity will appear here. Older entries are kept for debugging.'
                  : 'NZB downloads, searches and playback appear here.'}
              </Typography>
            </Box>
          ) : (
            <Box
              ref={scrollRef}
              role="log"
              aria-label="Recent activity"
              sx={{
                maxHeight: { xs: 300, sm: 360 },
                overflowY: 'auto',
                overscrollBehavior: 'contain',
                WebkitOverflowScrolling: 'touch',
                scrollbarWidth: 'thin',
                scrollbarColor: 'rgba(148, 163, 184, 0.4) transparent',
                '&::-webkit-scrollbar': { width: 6 },
                '&::-webkit-scrollbar-thumb': { bgcolor: 'divider', borderRadius: 99 },
                '&::-webkit-scrollbar-track': { bgcolor: 'transparent' },
              }}
            >
              <List dense disablePadding>
                {activity.entries.map((r, i) => (
                  <ListItem
                    key={r.seq}
                    divider={i < activity.entries.length - 1}
                    sx={{
                      px: 1.25,
                      py: 0.65,
                      gap: 0.85,
                      alignItems: 'flex-start',
                      '&:hover': { bgcolor: 'action.hover' },
                    }}
                  >
                    <Box
                      sx={{
                        width: 6,
                        height: 6,
                        borderRadius: '50%',
                        flexShrink: 0,
                        mt: '5px',
                        bgcolor:
                          r.level === 'error' ? 'error.main' : r.level === 'warn' ? 'warning.main' : 'secondary.main',
                      }}
                    />
                    <Box sx={{ minWidth: 0, flex: 1 }}>
                      <Stack direction="row" spacing={0.75} sx={{ alignItems: 'baseline', minWidth: 0 }}>
                        <Typography
                          variant="caption"
                          component="span"
                          sx={{
                            color: 'text.secondary',
                            fontFamily: 'ui-monospace, monospace',
                            fontSize: '0.58rem',
                            textTransform: 'uppercase',
                            letterSpacing: '0.05em',
                            bgcolor: 'action.hover',
                            borderRadius: 0.5,
                            px: 0.5,
                            flexShrink: 0,
                          }}
                        >
                          {r.module}
                        </Typography>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          title={new Date(r.at).toLocaleString()}
                          sx={{
                            ml: 'auto',
                            flexShrink: 0,
                            fontSize: '0.62rem',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          {fmtAgo(r.at)}
                        </Typography>
                      </Stack>
                      <Typography
                        variant="caption"
                        title={r.msg}
                        sx={{
                          display: '-webkit-box',
                          mt: 0.15,
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                          lineHeight: 1.4,
                          wordBreak: 'break-word',
                        }}
                      >
                        {r.msg}
                      </Typography>
                    </Box>
                  </ListItem>
                ))}
              </List>
            </Box>
          )}

          {activity?.truncated && (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', px: 1.25, py: 0.6, borderTop: '1px solid', borderColor: 'divider' }}
            >
              Showing the newest {activity.entries.length} of {activity.counts[range]}
            </Typography>
          )}
        </Card>
      </Box>

      {/* Per-provider */}
      {providers.length > 0 && (
        <Box>
          <CardHead title="Providers" aside={`${providers.length}`} />
          <Card>
            <List dense disablePadding>
              {providers.map((p, i) => (
                <ListItem key={p.providerId} divider={i < providers.length - 1} sx={{ px: 1.25, py: 0.75 }}>
                  <ListItemText
                    primary={
                      <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                        <Typography variant="body2" fontWeight={600} noWrap sx={{ minWidth: 0 }}>
                          {p.name || p.providerId}
                        </Typography>
                        {p.isBackup && <Chip size="small" label="Backup" variant="outlined" sx={{ flexShrink: 0 }} />}
                      </Stack>
                    }
                    secondary={
                      <Typography variant="caption" color="text.secondary" component="span">
                        {fmtSpeed(p.bytesPerSec)} · {fmtBytes(p.bytesDownloaded)} · {fmtPct(p.successRate)} ok
                        {p.inFlight ? ` · ${p.inFlight} in-flight` : ''}
                        {p.missingSegments ? ` · ${p.missingSegments} missing` : ''}
                      </Typography>
                    }
                  />
                  <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                    {Math.round(p.avgLatencyMs)} ms
                  </Typography>
                </ListItem>
              ))}
            </List>
          </Card>
        </Box>
      )}

      {/* Recent */}
      <Box>
        <CardHead title="Recent" aside={`${sessions.length}`} />
        {sessions.length === 0 ? (
          <Card><CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
            <Typography variant="body2" color="text.secondary">No recent plays yet.</Typography>
          </CardContent></Card>
        ) : (
          <Card>
            <List dense disablePadding>
              {sessions.map((s, i) => (
                <ListItem key={s.hash} divider={i < sessions.length - 1} sx={{ px: 1.25, py: 0.75 }}>
                  <ListItemText
                    primary={<Typography variant="body2" noWrap fontWeight={600}>{s.filename}</Typography>}
                    secondary={<Typography variant="caption" color="text.secondary" component="span">{s.live ? 'Live now' : 'Previously played'}</Typography>}
                  />
                  <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>{fmtBytes(s.size)}</Typography>
                </ListItem>
              ))}
            </List>
          </Card>
        )}
      </Box>
      </Stack>

      <Dialog
        open={hideOpen}
        onClose={() => {
          if (!hiding) setHideOpen(false);
        }}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Hide activity history?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            This hides the current entries from the dashboard. They stay on the server for 10 days,
            so they are still available for debugging. New activity will appear here as it happens.
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 2, pb: 1.5 }}>
          <Button onClick={() => setHideOpen(false)} disabled={hiding}>Cancel</Button>
          <Button onClick={hideLogs} variant="contained" disabled={hiding}>
            {hiding ? 'Hiding…' : 'Hide history'}
          </Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        open={!!toast}
        autoHideDuration={toast?.undo ? 6000 : 4000}
        onClose={() => setToast(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert
          severity={toast?.severity ?? 'success'}
          onClose={() => setToast(null)}
          sx={{ py: 0, alignItems: 'center' }}
          action={
            toast?.undo ? (
              <Button color="inherit" size="small" onClick={undoHide} sx={{ fontWeight: 700 }}>
                Undo
              </Button>
            ) : undefined
          }
        >
          {toast?.msg}
        </Alert>
      </Snackbar>
    </>
  );
}
