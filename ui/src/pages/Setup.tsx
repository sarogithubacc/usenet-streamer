import { useEffect, useState } from 'react';
import { Box, Button, ButtonBase, Card, CardContent, Stack, TextField, Typography } from '@mui/material';
import { apiClient, type Config, type Indexer } from '../api/client';

export default function Setup() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [msg, setMsg] = useState('');
  const [formErr, setFormErr] = useState<string | null>(null);
  const [maxSizeGB, setMaxSizeGB] = useState('0');
  const [maxResults, setMaxResults] = useState('20');
  /** Inline per-row test status near the Test button, keyed `kind:id`. */
  const [testStatus, setTestStatus] = useState<Record<string, { state: 'testing' | 'ok' | 'err'; text: string }>>({});

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const c = await apiClient.config();
        if (cancelled) return;
        setCfg(c);
        setMaxSizeGB(String(c.settings.maxSizeGB));
        setMaxResults(String(c.settings.maxResults));
      } catch (e) {
        if (!cancelled) setMsg((e as Error).message);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, []);

  if (!cfg) {
    return (
      <Stack spacing={2}>
        <Typography>Loading setup…</Typography>
      </Stack>
    );
  }

  const saveProvider = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    const item: Record<string, unknown> = {
      name: String(data.get('name') ?? ''),
      host: String(data.get('host') ?? ''),
      port: Number(data.get('port') ?? 563),
      username: String(data.get('username') ?? ''),
      password: String(data.get('password') ?? ''),
      maxConnections: Number(data.get('maxConnections') ?? 20),
      tls: Boolean(data.get('tls')),
      isBackup: Boolean(data.get('isBackup')),
    };
    if (!item.host) return;
    try {
      const next = await apiClient.save('provider', item);
      setCfg(next);
      setMsg('Provider added. Press Test to check the login.');
    } catch (e) {
      setFormErr((e as Error).message);
    }
  };

  const saveIndexer = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    const item: Record<string, unknown> = {
      name: String(data.get('name') ?? ''),
      url: String(data.get('url') ?? ''),
      apiKey: String(data.get('apiKey') ?? ''),
    };
    if (!/^https?:\/\//.test(String(item.url))) {
      setFormErr('Indexer URL must start with http:// or https://');
      return;
    }
    try {
      const next = await apiClient.save('indexer', item);
      setCfg(next);
      setMsg('Indexer added. Press Test to check the key.');
    } catch (e) {
      setFormErr((e as Error).message);
    }
  };

  const saveSettings = async () => {
    try {
      const next = await apiClient.save('settings', { maxSizeGB: Number(maxSizeGB) || 0, maxResults: Math.min(60, Math.max(1, Number(maxResults) || 20)) });
      setCfg(next);
      setMsg('Saved');
    } catch (e) {
      setFormErr((e as Error).message);
    }
  };

  const test = async (kind: 'provider' | 'indexer', id: string) => {
    const key = `${kind}:${id}`;
    setFormErr(null);
    setTestStatus((m) => ({ ...m, [key]: { state: 'testing', text: 'Checking…' } }));
    try {
      const r = await apiClient.test(kind, id);
      setTestStatus((m) => ({ ...m, [key]: { state: 'ok', text: r.message } }));
    } catch (e) {
      setTestStatus((m) => ({ ...m, [key]: { state: 'err', text: (e as Error).message } }));
    }
  };

  const del = async (kind: 'provider' | 'indexer', id: string) => {
    const next = await apiClient.delete(kind, id);
    setCfg(next);
    setMsg('Removed');
  };

  return (
    <Stack spacing={3}>
      <Card>
        <CardContent>
          <Typography variant="h2" sx={{ fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.09em', color: 'text.secondary', mb: 1.5, fontWeight: 700 }}>
            Stremio addon
          </Typography>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 1 }}>
            <TextField fullWidth size="small" value={cfg.addon} InputProps={{ readOnly: true }} />
            <Button onClick={() => void navigator.clipboard.writeText(cfg.addon).catch(() => undefined)}>Copy</Button>
          </Box>
          <Typography variant="body2" color="text.secondary">
            Paste this into Stremio's addon search, or install it directly. Stremio needs https for servers other than localhost.
          </Typography>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <Typography variant="h2" sx={{ fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.09em', color: 'text.secondary', mb: 1.5, fontWeight: 700 }}>
            Usenet providers
          </Typography>
          {cfg.providers.map((p) => (
            <Box key={p.id} sx={{ py: 1, borderBottom: 1, borderColor: 'divider' }}>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1 }}>
                <Box>
                  <Typography fontWeight={650}>{p.name}{p.isBackup ? ' (backup)' : ''}</Typography>
                  <Typography variant="body2" color="text.secondary">{p.host}:{p.port} · {p.maxConnections} connections</Typography>
                </Box>
                <Stack direction="row" spacing={1}>
                  <ButtonBase onClick={() => void test('provider', p.id)}>Test</ButtonBase>
                  <ButtonBase onClick={() => void del('provider', p.id)}>Remove</ButtonBase>
                </Stack>
              </Box>
              {testStatus[`provider:${p.id}`] && (
                <Typography
                  variant="body2"
                  color={testStatus[`provider:${p.id}`].state === 'err' ? 'error' : testStatus[`provider:${p.id}`].state === 'ok' ? 'secondary' : 'text.secondary'}
                  sx={{ mt: 0.5, overflowWrap: 'anywhere' }}
                >
                  {testStatus[`provider:${p.id}`].text}
                </Typography>
              )}
            </Box>
          ))}
          {cfg.providers.length === 0 && <Typography color="text.secondary">No provider yet.</Typography>}
          <form onSubmit={(e) => { e.preventDefault(); const f = e.currentTarget; void saveProvider(f).then(() => f.reset()); }}>
            <Typography variant="body2" sx={{ mt: 2, mb: 1, fontWeight: 700 }}>Add a provider</Typography>
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1 }}>
              <TextField size="small" name="name" label="Name (optional)" autoComplete="off" />
              <TextField size="small" name="host" label="Host" placeholder="news.provider.com" autoComplete="off" required />
              <TextField size="small" name="port" label="Port" type="number" defaultValue={563} />
              <TextField size="small" name="username" label="Username" autoComplete="off" />
              <TextField size="small" name="password" label="Password" type="password" autoComplete="new-password" />
              <TextField size="small" name="maxConnections" label="Connections" type="number" defaultValue={20} />
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.85rem' }}>
                <input type="checkbox" name="tls" defaultChecked /> Use TLS
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.85rem' }}>
                <input type="checkbox" name="isBackup" /> Backup only
              </label>
            </Box>
            <Button type="submit" variant="contained" sx={{ mt: 1.5, bgcolor: 'primary.main', color: '#0b1020' }}>Add provider</Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <Typography variant="h2" sx={{ fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.09em', color: 'text.secondary', mb: 1.5, fontWeight: 700 }}>
            Indexers
          </Typography>
          {cfg.indexers.map((i: Indexer) => (
            <Box key={i.id} sx={{ py: 1, borderBottom: 1, borderColor: 'divider' }}>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1 }}>
                <Box>
                  <Typography fontWeight={650}>{i.name}</Typography>
                  <Typography variant="body2" color="text.secondary">{i.url}</Typography>
                </Box>
                <Stack direction="row" spacing={1}>
                  <ButtonBase onClick={() => void test('indexer', i.id)}>Test</ButtonBase>
                  <ButtonBase onClick={() => void del('indexer', i.id)}>Remove</ButtonBase>
                </Stack>
              </Box>
              {testStatus[`indexer:${i.id}`] && (
                <Typography
                  variant="body2"
                  color={testStatus[`indexer:${i.id}`].state === 'err' ? 'error' : testStatus[`indexer:${i.id}`].state === 'ok' ? 'secondary' : 'text.secondary'}
                  sx={{ mt: 0.5, overflowWrap: 'anywhere' }}
                >
                  {testStatus[`indexer:${i.id}`].text}
                </Typography>
              )}
            </Box>
          ))}
          <form onSubmit={(e) => { e.preventDefault(); const f = e.currentTarget; void saveIndexer(f).then(() => f.reset()); }}>
            <Typography variant="body2" sx={{ mt: 2, mb: 1, fontWeight: 700 }}>Add an indexer</Typography>
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1 }}>
              <TextField size="small" name="name" label="Name (optional)" />
              <TextField size="small" name="url" label="URL" placeholder="https://indexer.example" type="url" autoComplete="off" required />
              <TextField size="small" name="apiKey" label="API key" type="password" autoComplete="off" sx={{ gridColumn: '1 / -1' }} />
            </Box>
            <Button type="submit" variant="contained" sx={{ mt: 1.5, bgcolor: 'primary.main', color: '#0b1020' }}>Add indexer</Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <Typography variant="h2" sx={{ fontSize: '0.74rem', textTransform: 'uppercase', letterSpacing: '0.09em', color: 'text.secondary', mb: 1.5, fontWeight: 700 }}>
            Addon results
          </Typography>
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
            <TextField id="maxSize" type="number" value={maxSizeGB} onChange={(e) => setMaxSizeGB(e.target.value)} label="Largest file in GB, 0 for no limit" />
            <TextField id="maxRes" type="number" value={maxResults} onChange={(e) => setMaxResults(e.target.value)} label="Streams per title" />
          </Box>
          <Button variant="contained" sx={{ mt: 2, bgcolor: 'primary.main', color: '#0b1020' }} onClick={() => void saveSettings()}>
            Save
          </Button>
        </CardContent>
      </Card>

      {msg && <Typography>{msg}</Typography>}
      {formErr && <Typography color="error">{formErr}</Typography>}
    </Stack>
  );
}
