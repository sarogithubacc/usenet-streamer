import { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  FormControlLabel,
  Stack,
  TextField,
  Typography,
  ButtonBase,
} from '@mui/material';
import { apiClient, type Config, type Indexer } from '../api/client';

type TestState = { state: 'testing' | 'ok' | 'err'; text: string };

const emptyProvider = {
  name: '', host: '', port: '563', username: '', password: '',
  maxConnections: '20', tls: true, isBackup: false,
};

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <Typography variant="overline" className="section-label" sx={{ px: 0.5, display: 'block' }}>{children}</Typography>;
}

function TestBadge({ s }: { s?: TestState }) {
  if (!s) return null;
  const color = s.state === 'err' ? 'error.main' : s.state === 'ok' ? 'secondary.main' : 'text.secondary';
  return (
    <Typography variant="caption" sx={{ display: 'block', mt: 0.5, color, overflowWrap: 'anywhere', lineHeight: 1.35 }}>
      {s.text}
    </Typography>
  );
}

export default function Setup() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [maxSizeGB, setMaxSizeGB] = useState('0');
  const [maxResults, setMaxResults] = useState('20');
  const [testStatus, setTestStatus] = useState<Record<string, TestState>>({});
  const [prov, setProv] = useState({ ...emptyProvider });
  const [idx, setIdx] = useState({ name: '', url: '', apiKey: '' });
  const [editingProvider, setEditingProvider] = useState<string | null>(null);
  const [editingIndexer, setEditingIndexer] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const c = await apiClient.config();
        if (cancelled) return;
        setCfg(c);
        setMaxSizeGB(String(c.settings.maxSizeGB));
        setMaxResults(String(c.settings.maxResults));
      } catch (e) { if (!cancelled) setErr((e as Error).message); }
    })();
    return () => { cancelled = true; };
  }, []);

  const test = async (kind: 'provider' | 'indexer', id: string) => {
    const key = `${kind}:${id}`;
    setErr(null);
    setTestStatus((m) => ({ ...m, [key]: { state: 'testing', text: 'Checking…' } }));
    try {
      const r = await apiClient.test(kind, id);
      setTestStatus((m) => ({ ...m, [key]: { state: 'ok', text: r.message } }));
    } catch (e) {
      setTestStatus((m) => ({ ...m, [key]: { state: 'err', text: (e as Error).message } }));
    }
  };

  const del = async (kind: 'provider' | 'indexer', id: string) => {
    setErr(null);
    try {
      setCfg(await apiClient.delete(kind, id));
      if (kind === 'provider' && editingProvider === id) resetProviderForm();
      if (kind === 'indexer' && editingIndexer === id) resetIndexerForm();
      setMsg('Removed');
    } catch (e) { setErr((e as Error).message); }
  };

  if (!cfg) {
    return <Typography variant="body2" color="text.secondary" sx={{ px: 1 }}>Loading setup…</Typography>;
  }

  const resetProviderForm = () => {
    setProv({ ...emptyProvider });
    setEditingProvider(null);
  };

  const resetIndexerForm = () => {
    setIdx({ name: '', url: '', apiKey: '' });
    setEditingIndexer(null);
  };

  const editProvider = (p: Config['providers'][number]) => {
    setEditingProvider(p.id);
    setProv({
      name: p.name, host: p.host, port: String(p.port),
      username: p.username ?? '', password: '',
      maxConnections: String(p.maxConnections), tls: p.tls, isBackup: p.isBackup,
    });
    setMsg('');
    setErr(null);
  };

  const editIndexer = (i: Indexer) => {
    setEditingIndexer(i.id);
    setIdx({ name: i.name, url: i.url, apiKey: '' });
    setMsg('');
    setErr(null);
  };

  const saveProvider = async () => {
    if (!prov.host.trim()) return;
    setErr(null);
    try {
      const next = await apiClient.save('provider', {
        id: editingProvider ?? undefined,
        name: prov.name, host: prov.host.trim(), port: Number(prov.port) || 563,
        username: prov.username, password: prov.password,
        maxConnections: Math.min(100, Math.max(1, Number(prov.maxConnections) || 20)),
        tls: prov.tls, isBackup: prov.isBackup,
      });
      setCfg(next);
      setMsg(editingProvider ? 'Provider updated.' : 'Provider added. Press Test to check the login.');
      resetProviderForm();
    } catch (e) { setErr((e as Error).message); }
  };

  const saveIndexer = async () => {
    if (!/^https?:\/\//.test(idx.url)) { setErr('Indexer URL must start with http:// or https://'); return; }
    setErr(null);
    try {
      const next = await apiClient.save('indexer', {
        id: editingIndexer ?? undefined,
        name: idx.name, url: idx.url.trim(), apiKey: idx.apiKey,
      });
      setCfg(next);
      setMsg(editingIndexer ? 'Indexer updated.' : 'Indexer added. Press Test to check the key.');
      resetIndexerForm();
    } catch (e) { setErr((e as Error).message); }
  };

  const saveSettings = async () => {
    setErr(null);
    try {
      const next = await apiClient.save('settings', {
        maxSizeGB: Number(maxSizeGB) || 0,
        maxResults: Math.min(60, Math.max(1, Number(maxResults) || 20)),
      });
      setCfg(next); setMsg('Saved');
    } catch (e) { setErr((e as Error).message); }
  };

  const addonStremio = cfg.addon.replace(/^https?:/, 'stremio:');

  return (
    <Stack spacing={1.5}>
      {msg && <Alert severity="success" sx={{ py: 0 }} onClose={() => setMsg('')}>{msg}</Alert>}
      {err && <Alert severity="error" sx={{ py: 0 }} onClose={() => setErr(null)}>{err}</Alert>}

      {/* Stremio addon */}
      <SectionTitle>Stremio addon</SectionTitle>
      <Card><CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
        <Box sx={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 1 }}>
          <TextField fullWidth value={cfg.addon} InputProps={{ readOnly: true }} sx={{ '& input': { fontSize: '0.74rem' } }} />
          <Button variant="outlined" onClick={() => void navigator.clipboard.writeText(cfg.addon).catch(() => undefined)}>Copy</Button>
        </Box>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
          Paste into Stremio's addon search, or <a href={addonStremio} style={{ color: '#7c9cff' }}>install directly</a>. Stremio needs https off localhost.
        </Typography>
      </CardContent></Card>

      {/* Providers */}
      <SectionTitle>Usenet providers</SectionTitle>
      <Card><CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
        {cfg.providers.length === 0 && <Typography variant="body2" color="text.secondary">No provider yet.</Typography>}
        {cfg.providers.map((p, i) => (
          <Box key={p.id} sx={{ py: 0.75, borderTop: i ? '1px solid' : 'none', borderColor: 'divider' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, alignItems: 'flex-start' }}>
              <Box sx={{ minWidth: 0 }}>
                <Typography variant="body2" fontWeight={650} noWrap>{p.name}{p.isBackup ? ' (backup)' : ''}</Typography>
                <Typography variant="caption" color="text.secondary" noWrap>
                  {p.host}:{p.port} · {p.maxConnections} conn{p.tls ? ' · TLS' : ''}
                </Typography>
              </Box>
              <Stack direction="row" spacing={0.75} sx={{ flexShrink: 0 }}>
                <ButtonBase onClick={() => editProvider(p)} sx={{ fontSize: '0.74rem', color: 'text.secondary' }}>Edit</ButtonBase>
                <ButtonBase onClick={() => void test('provider', p.id)} sx={{ fontSize: '0.74rem', fontWeight: 650, color: 'primary.main' }}>Test</ButtonBase>
                <ButtonBase onClick={() => void del('provider', p.id)} sx={{ fontSize: '0.74rem', color: 'text.secondary' }}>Remove</ButtonBase>
              </Stack>
            </Box>
            <TestBadge s={testStatus[`provider:${p.id}`]} />
          </Box>
        ))}

        <Box sx={{ borderTop: '1px solid', borderColor: 'divider', pt: 1.25, mt: 1.25 }}>
          <Typography variant="subtitle2" sx={{ mb: 1 }}>{editingProvider ? 'Edit provider' : 'Add a provider'}</Typography>
          <Box className="grid-2xs">
            <TextField label="Name" value={prov.name} onChange={(e) => setProv({ ...prov, name: e.target.value })} />
            <TextField label="Host" placeholder="news.provider.com" value={prov.host} onChange={(e) => setProv({ ...prov, host: e.target.value })} />
            <TextField label="Port" type="number" value={prov.port} onChange={(e) => setProv({ ...prov, port: e.target.value })} />
            <TextField label="Connections" type="number" value={prov.maxConnections} onChange={(e) => setProv({ ...prov, maxConnections: e.target.value })} />
            <TextField label="Username" value={prov.username} onChange={(e) => setProv({ ...prov, username: e.target.value })} />
            <TextField
              label="Password"
              type="password"
              value={prov.password}
              placeholder={editingProvider && cfg.providers.find((p) => p.id === editingProvider)?.hasPassword ? 'unchanged' : ''}
              onChange={(e) => setProv({ ...prov, password: e.target.value })}
            />
          </Box>
          <Stack direction="row" spacing={1} sx={{ mt: 1, flexWrap: 'wrap', alignItems: 'center' }}>
            <FormControlLabel sx={{ m: 0 }} control={<Checkbox size="small" checked={prov.tls} onChange={(e) => setProv({ ...prov, tls: e.target.checked })} />} label={<Typography variant="caption">Use TLS</Typography>} />
            <FormControlLabel sx={{ m: 0 }} control={<Checkbox size="small" checked={prov.isBackup} onChange={(e) => setProv({ ...prov, isBackup: e.target.checked })} />} label={<Typography variant="caption">Backup only</Typography>} />
            {editingProvider && (
              <Button variant="text" onClick={resetProviderForm} sx={{ minHeight: 34 }}>Cancel</Button>
            )}
            <Button variant="contained" onClick={() => void saveProvider()} sx={{ ml: editingProvider ? 0 : 'auto' }}>
              {editingProvider ? 'Save changes' : 'Add provider'}
            </Button>
          </Stack>
        </Box>
      </CardContent></Card>

      {/* Indexers */}
      <SectionTitle>Indexers</SectionTitle>
      <Card><CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
          Any Newznab indexer, incl. NZBHydra2, Prowlarr, most direct indexers.
        </Typography>
        {cfg.indexers.length === 0 && <Typography variant="body2" color="text.secondary">No indexer yet.</Typography>}
        {cfg.indexers.map((i: Indexer, n: number) => (
          <Box key={i.id} sx={{ py: 0.75, borderTop: n ? '1px solid' : 'none', borderColor: 'divider' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, alignItems: 'flex-start' }}>
              <Box sx={{ minWidth: 0 }}>
                <Typography variant="body2" fontWeight={650} noWrap>{i.name}</Typography>
                <Typography variant="caption" color="text.secondary" noWrap>{i.url}</Typography>
              </Box>
              <Stack direction="row" spacing={0.75} sx={{ flexShrink: 0 }}>
                <ButtonBase onClick={() => editIndexer(i)} sx={{ fontSize: '0.74rem', color: 'text.secondary' }}>Edit</ButtonBase>
                <ButtonBase onClick={() => void test('indexer', i.id)} sx={{ fontSize: '0.74rem', fontWeight: 650, color: 'primary.main' }}>Test</ButtonBase>
                <ButtonBase onClick={() => void del('indexer', i.id)} sx={{ fontSize: '0.74rem', color: 'text.secondary' }}>Remove</ButtonBase>
              </Stack>
            </Box>
            <TestBadge s={testStatus[`indexer:${i.id}`]} />
          </Box>
        ))}

        <Box sx={{ borderTop: '1px solid', borderColor: 'divider', pt: 1.25, mt: 1.25 }}>
          <Typography variant="subtitle2" sx={{ mb: 1 }}>{editingIndexer ? 'Edit indexer' : 'Add an indexer'}</Typography>
          <Box className="grid-2xs">
            <TextField label="Name" value={idx.name} onChange={(e) => setIdx({ ...idx, name: e.target.value })} />
            <TextField label="URL" type="url" placeholder="https://indexer.example" value={idx.url} onChange={(e) => setIdx({ ...idx, url: e.target.value })} />
            <TextField
              label="API key"
              type="password"
              value={idx.apiKey}
              placeholder={editingIndexer && cfg.indexers.find((i) => i.id === editingIndexer)?.hasKey ? 'unchanged' : ''}
              onChange={(e) => setIdx({ ...idx, apiKey: e.target.value })}
              sx={{ gridColumn: '1 / -1' }}
            />
          </Box>
          <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
            {editingIndexer && (
              <Button variant="text" onClick={resetIndexerForm} sx={{ minHeight: 34 }}>Cancel</Button>
            )}
            <Button variant="contained" onClick={() => void saveIndexer()}>
              {editingIndexer ? 'Save changes' : 'Add indexer'}
            </Button>
          </Stack>
        </Box>
      </CardContent></Card>

      {/* Addon results */}
      <SectionTitle>Addon results</SectionTitle>
      <Card><CardContent sx={{ p: 1.25, '&:last-child': { pb: 1.25 } }}>
        <Box className="grid-2xs">
          <TextField label="Largest file in GB, 0 for no limit" type="number" value={maxSizeGB} onChange={(e) => setMaxSizeGB(e.target.value)} />
          <TextField label="Streams per title" type="number" value={maxResults} onChange={(e) => setMaxResults(e.target.value)} />
        </Box>
        <Button variant="contained" onClick={() => void saveSettings()} sx={{ mt: 1 }}>Save</Button>
      </CardContent></Card>
    </Stack>
  );
}
