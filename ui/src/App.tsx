import { useEffect, useState } from 'react';
import { Box, ButtonBase, Stack, CircularProgress, Alert } from '@mui/material';
import { apiClient, type Stats } from './api/client';
import Dashboard from './pages/Dashboard';
import Setup from './pages/Setup';

export type Tab = 'dashboard' | 'setup';

const TABS: Tab[] = ['dashboard', 'setup'];

export function App() {
  const [tab, setTab] = useState<Tab>('dashboard');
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
    const t = window.setInterval(load, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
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
            onClick={() => setTab(t)}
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
