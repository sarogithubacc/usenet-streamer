import { useEffect, useState } from 'react';
import { Box, ButtonBase, Stack, CircularProgress, Alert } from '@mui/material';
import { apiClient, type Stats } from './api/client';
import Dashboard from './pages/Dashboard';
import Setup from './pages/Setup';

export type Tab = 'dashboard' | 'setup';

const TABS: Tab[] = ['dashboard', 'setup'];

/** Tabs are deep-linkable so a refresh or bookmark keeps the current page. */
function tabFromUrl(): Tab {
  return new URLSearchParams(window.location.search).get('tab') === 'setup' ? 'setup' : 'dashboard';
}

export function App() {
  const [tab, setTab] = useState<Tab>(tabFromUrl);
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);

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
    // Poll only while visible: a phone in a pocket should not keep waking the
    // radio (or the server) every two seconds.
    const t = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 2000);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return (
    <Box className="app-shell">
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, px: 0.5 }}>
        <Box>
          <Box className="app-title" component="h1">Usenet Streaming</Box>
          <Box className="app-subtitle">Your Usenet provider, straight to your player</Box>
        </Box>
      </Box>

      <Stack
        direction="row"
        spacing={0.5}
        sx={{ p: 0.5, bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 999 }}
      >
        {TABS.map((t) => (
          <ButtonBase
            key={t}
            onClick={() => {
              setTab(t);
              const u = new URL(window.location.href);
              if (t === 'setup') u.searchParams.set('tab', 'setup');
              else u.searchParams.delete('tab');
              window.history.replaceState(null, '', u);
            }}
            sx={{
              flex: 1,
              bgcolor: tab === t ? 'primary.main' : 'transparent',
              color: tab === t ? '#0b1020' : 'text.secondary',
              borderRadius: 999,
              minHeight: 36,
              px: 2,
              fontWeight: 650,
              fontSize: '0.82rem',
            }}
          >
            {t[0].toUpperCase() + t.slice(1)}
          </ButtonBase>
        ))}
      </Stack>

      {tab === 'dashboard' && <Dashboard stats={stats} error={statsError} />}
      {tab === 'setup' && <Setup />}

      {statsError && <Alert severity="error" sx={{ py: 0 }}>Live stats unavailable: {statsError}</Alert>}
      {!stats && !statsError && (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
          <CircularProgress size={24} />
        </Box>
      )}
    </Box>
  );
}
