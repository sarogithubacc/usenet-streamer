import { useCallback, useEffect, useState } from 'react';
import { Box, ButtonBase, Stack, Typography, CircularProgress, Alert } from '@mui/material';
import { apiClient, type LiveStream, type Stats } from './api/client';
import Dashboard from './pages/Dashboard';
import Watch from './pages/Watch';
import Setup from './pages/Setup';

export type Tab = 'dashboard' | 'watch' | 'setup';

export function App() {
  const [tab, setTab] = useState<Tab>('dashboard');
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [playTarget, setPlayTarget] = useState<LiveStream | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      apiClient
        .stats()
        .then((s) => {
          if (!cancelled) {
            setStats(s);
            setStatsError(null);
          }
        })
        .catch((e: Error) => {
          if (!cancelled) setStatsError(e.message);
        });
    void load();
    const t = window.setInterval(load, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, []);

  const openStream = (s: LiveStream) => {
    setPlayTarget(s);
    setTab('watch');
  };

  const clearPlayTarget = useCallback(() => setPlayTarget(null), []);

  return (
    <Box className="app-shell">
      <Box>
        <Typography variant="h1" component="h1" fontSize="clamp(1.55rem, 7vw, 2.05rem)" letterSpacing="-0.035em">
          Usenet Streaming
          <Box component="small" sx={{ display: 'block', fontSize: '0.86rem', fontWeight: 400, color: 'text.secondary', mt: 1 }}>
            Your Usenet provider, straight to your player
          </Box>
        </Typography>
      </Box>

      <Stack direction="row" spacing={1} sx={{ justifyContent: 'center' }}>
        {(['dashboard', 'watch', 'setup'] as Tab[]).map((t) => (
          <ButtonBase
            key={t}
            onClick={() => setTab(t)}
            sx={{
              bgcolor: tab === t ? 'primary.main' : 'transparent',
              color: tab === t ? '#0b1020' : 'text.secondary',
              borderRadius: 999,
              minHeight: 42,
              px: 3,
              fontWeight: 650,
              '&:hover': { bgcolor: tab === t ? 'primary.main' : 'action.hover' },
            }}
          >
            {t[0].toUpperCase() + t.slice(1)}
          </ButtonBase>
        ))}
      </Stack>

      {tab === 'dashboard' && (
        <Dashboard stats={stats} error={statsError} onOpenStream={openStream} />
      )}
      {tab === 'watch' && <Watch playTarget={playTarget} clearPlayTarget={clearPlayTarget} />}
      {tab === 'setup' && <Setup />}

      {statsError && <Alert severity="error">Live stats unavailable: {statsError}</Alert>}
      {!stats && !statsError && (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
          <CircularProgress />
        </Box>
      )}
    </Box>
  );
}
