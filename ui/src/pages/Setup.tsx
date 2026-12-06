import { useEffect, useState, type ReactNode } from 'react';
import {
  Alert,
  Avatar,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  IconButton,
  List,
  ListItem,
  Menu,
  MenuItem,
  Snackbar,
  Stack,
  TextField,
  Tooltip,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import CloseIcon from '@mui/icons-material/Close';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import DnsOutlinedIcon from '@mui/icons-material/DnsOutlined';
import EditIcon from '@mui/icons-material/Edit';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import LinkOutlinedIcon from '@mui/icons-material/LinkOutlined';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import { apiClient, type Config, type Indexer, type Provider } from '../api/client';

type Kind = 'provider' | 'indexer';
type TestState = { state: 'testing' | 'ok' | 'err'; text: string };
type MenuState = { kind: Kind; id: string; anchor: HTMLElement } | null;
type ConfirmState = { kind: Kind; id: string; name: string } | null;

const emptyProvider = {
  name: '', host: '', port: '563', username: '', password: '',
  maxConnections: '20', tls: true, isBackup: false,
};
const emptyIndexer = { name: '', url: '', apiKey: '' };

const providerLabel = (p: Provider) => p.name?.trim() || p.host || p.id;
const indexerLabel = (i: Indexer) => i.name?.trim() || i.url || i.id;
const initial = (value: string) => (value.trim()[0] || '?').toUpperCase();

/** Turn low-level socket/NNTP errors into something actionable on a phone. */
function friendlyTestError(message: string): string {
  if (/ECONNREFUSED/i.test(message)) return 'Connection refused. Check the host and port.';
  if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return 'Host not found. Check the server address.';
  if (/timed out/i.test(message)) return 'Connection timed out. Check the host, port and TLS setting.';
  if (/401|unauthori[sz]ed/i.test(message)) return 'Rejected the API key (401). Check the key.';
  if (/certificate|self[- ]signed|TLS/i.test(message)) return 'TLS handshake failed. Try the other TLS setting or port.';
  if (/Login rejected|Wrong username|authentication/i.test(message)) return 'Login rejected. Check the username and password.';
  if (/fetch failed/i.test(message)) return 'Could not reach the indexer. Check the URL and network.';
  if (/404/.test(message)) return 'Indexer URL not found (404). Check the API URL.';
  return message;
}

/** Card with a compact, consistent header (Setup uses these instead of floating labels). */
function Panel({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start', justifyContent: 'space-between' }}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="h6">{title}</Typography>
            {description && (
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25, lineHeight: 1.4 }}>
                {description}
              </Typography>
            )}
          </Box>
          {action}
        </Stack>
        <Box sx={{ mt: 1.25 }}>{children}</Box>
      </CardContent>
    </Card>
  );
}

function TestBadge({ s }: { s?: TestState }) {
  if (!s) return null;
  const color = s.state === 'err' ? 'error.main' : s.state === 'ok' ? 'secondary.main' : 'text.secondary';
  return (
    <Stack direction="row" spacing={0.5} role="status" sx={{ alignItems: 'flex-start', mt: 0.5, color }}>
      {s.state === 'testing' ? (
        <CircularProgress size={12} sx={{ mt: '2px', color: 'inherit' }} />
      ) : s.state === 'ok' ? (
        <CheckCircleIcon sx={{ fontSize: 14, mt: '2px' }} />
      ) : (
        <ErrorOutlineIcon sx={{ fontSize: 14, mt: '2px' }} />
      )}
      <Typography variant="caption" sx={{ color: 'inherit', lineHeight: 1.35, overflowWrap: 'anywhere' }}>
        {s.text}
      </Typography>
    </Stack>
  );
}

function EmptyState({
  icon,
  title,
  hint,
  action,
}: {
  icon: ReactNode;
  title: string;
  hint: string;
  action: ReactNode;
}) {
  return (
    <Box sx={{ textAlign: 'center', px: 2, py: 2.5 }}>
      <Avatar sx={{ mx: 'auto', mb: 1, width: 42, height: 42, bgcolor: 'rgba(124,156,255,0.12)', color: 'primary.main' }}>
        {icon}
      </Avatar>
      <Typography variant="body2" fontWeight={650}>{title}</Typography>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25, mb: 1.5 }}>
        {hint}
      </Typography>
      {action}
    </Box>
  );
}

export default function Setup() {
  const theme = useTheme();
  const fullScreen = useMediaQuery(theme.breakpoints.down('sm'));

  const [cfg, setCfg] = useState<Config | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [snack, setSnack] = useState('');
  const [saving, setSaving] = useState(false);

  const [maxSizeGB, setMaxSizeGB] = useState('0');
  const [maxResults, setMaxResults] = useState('20');

  const [testStatus, setTestStatus] = useState<Record<string, TestState>>({});
  const [menu, setMenu] = useState<MenuState>(null);
  const [confirm, setConfirm] = useState<ConfirmState>(null);

  const [prov, setProv] = useState({ ...emptyProvider });
  const [providerOpen, setProviderOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<string | null>(null);

  const [idx, setIdx] = useState({ ...emptyIndexer });
  const [indexerOpen, setIndexerOpen] = useState(false);
  const [editingIndexer, setEditingIndexer] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadErr(null);
    (async () => {
      try {
        const c = await apiClient.config();
        if (cancelled) return;
        setCfg(c);
        setMaxSizeGB(String(c.settings.maxSizeGB));
        setMaxResults(String(c.settings.maxResults));
      } catch (e) {
        if (!cancelled) setLoadErr((e as Error).message);
      }
    })();
    return () => { cancelled = true; };
  }, [reload]);

  if (!cfg) {
    if (loadErr) {
      return (
        <Alert
          severity="error"
          action={<Button color="inherit" size="small" onClick={() => setReload((n) => n + 1)}>Retry</Button>}
        >
          Could not load setup: {loadErr}
        </Alert>
      );
    }
    return <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress size={24} /></Box>;
  }

  /** Keep the addon URL if an older server omits it from a mutation response. */
  const applyCfg = (next: Config) =>
    setCfg((prev) => ({ ...next, addon: next.addon || prev?.addon || '' }));

  const resetProviderForm = () => {
    setProv({ ...emptyProvider });
    setEditingProvider(null);
    setFormErr(null);
  };

  const resetIndexerForm = () => {
    setIdx({ ...emptyIndexer });
    setEditingIndexer(null);
    setFormErr(null);
  };

  const openAddProvider = () => {
    resetProviderForm();
    setProviderOpen(true);
  };

  const openEditProvider = (p: Provider) => {
    setEditingProvider(p.id);
    setProv({
      name: p.name, host: p.host, port: String(p.port),
      username: p.username ?? '', password: '',
      maxConnections: String(p.maxConnections), tls: p.tls, isBackup: p.isBackup,
    });
    setFormErr(null);
    setProviderOpen(true);
  };

  const openAddIndexer = () => {
    resetIndexerForm();
    setIndexerOpen(true);
  };

  const openEditIndexer = (i: Indexer) => {
    setEditingIndexer(i.id);
    setIdx({ name: i.name, url: i.url, apiKey: '' });
    setFormErr(null);
    setIndexerOpen(true);
  };

  const closeProvider = () => {
    setProviderOpen(false);
    resetProviderForm();
  };

  const closeIndexer = () => {
    setIndexerOpen(false);
    resetIndexerForm();
  };

  const runTest = async (kind: Kind, id: string) => {
    const key = `${kind}:${id}`;
    setTestStatus((m) => ({ ...m, [key]: { state: 'testing', text: 'Checking connection…' } }));
    try {
      const r = await apiClient.test(kind, id);
      setTestStatus((m) => ({ ...m, [key]: { state: 'ok', text: r.message || 'Connected' } }));
    } catch (e) {
      setTestStatus((m) => ({ ...m, [key]: { state: 'err', text: friendlyTestError((e as Error).message) } }));
    }
  };

  const saveProvider = async () => {
    if (!prov.host.trim()) { setFormErr('Host is required.'); return; }
    const wasEditing = !!editingProvider;
    const before = new Set(cfg.providers.map((p) => p.id));
    setFormErr(null);
    setSaving(true);
    try {
      const next = await apiClient.save('provider', {
        id: editingProvider ?? undefined,
        name: prov.name.trim(), host: prov.host.trim(),
        port: Math.min(65535, Math.max(1, Number(prov.port) || 563)),
        username: prov.username, password: prov.password,
        maxConnections: Math.min(100, Math.max(1, Number(prov.maxConnections) || 20)),
        tls: prov.tls, isBackup: prov.isBackup,
      });
      applyCfg(next);
      closeProvider();
      setSnack(wasEditing ? 'Provider updated. Checking the login…' : 'Provider added. Checking the login…');
      // Validate right away so a typo shows up on the row instead of at playback.
      const saved = wasEditing
        ? next.providers.find((p) => p.id === editingProvider)
        : next.providers.find((p) => !before.has(p.id));
      if (saved) void runTest('provider', saved.id);
    } catch (e) {
      setFormErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const saveIndexer = async () => {
    if (!/^https?:\/\//.test(idx.url.trim())) { setFormErr('URL must start with http:// or https://.'); return; }
    const wasEditing = !!editingIndexer;
    const before = new Set(cfg.indexers.map((i) => i.id));
    setFormErr(null);
    setSaving(true);
    try {
      const next = await apiClient.save('indexer', {
        id: editingIndexer ?? undefined,
        name: idx.name.trim(), url: idx.url.trim(), apiKey: idx.apiKey,
      });
      applyCfg(next);
      closeIndexer();
      setSnack(wasEditing ? 'Indexer updated. Checking the key…' : 'Indexer added. Checking the key…');
      const saved = wasEditing
        ? next.indexers.find((i) => i.id === editingIndexer)
        : next.indexers.find((i) => !before.has(i.id));
      if (saved) void runTest('indexer', saved.id);
    } catch (e) {
      setFormErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const saveSettings = async () => {
    setErr(null);
    try {
      const next = await apiClient.save('settings', {
        maxSizeGB: Math.max(0, Number(maxSizeGB) || 0),
        maxResults: Math.min(60, Math.max(1, Number(maxResults) || 20)),
      });
      applyCfg(next);
      setMaxSizeGB(String(next.settings.maxSizeGB));
      setMaxResults(String(next.settings.maxResults));
      setSnack('Preferences saved.');
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const removeTarget = async () => {
    if (!confirm) return;
    const target = confirm;
    setConfirm(null);
    setErr(null);
    try {
      applyCfg(await apiClient.delete(target.kind, target.id));
      setTestStatus((m) => {
        const next = { ...m };
        delete next[`${target.kind}:${target.id}`];
        return next;
      });
      setSnack(target.kind === 'provider' ? 'Provider removed.' : 'Indexer removed.');
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setSnack(label);
    } catch {
      setErr('Could not copy to the clipboard.');
    }
  };

  const addonStremio = cfg.addon.replace(/^https?:/, 'stremio:');
  const currentProvider = editingProvider ? cfg.providers.find((p) => p.id === editingProvider) : undefined;
  const currentIndexer = editingIndexer ? cfg.indexers.find((i) => i.id === editingIndexer) : undefined;
  const menuTarget = menu
    ? menu.kind === 'provider'
      ? cfg.providers.find((p) => p.id === menu.id)
      : cfg.indexers.find((i) => i.id === menu.id)
    : undefined;

  const addButton = (kind: Kind) => (
    <Button
      size="small"
      variant="outlined"
      startIcon={<AddIcon />}
      onClick={kind === 'provider' ? openAddProvider : openAddIndexer}
      sx={{ flexShrink: 0 }}
    >
      Add
    </Button>
  );

  return (
    <Stack spacing={1.5}>
      {err && <Alert severity="error" sx={{ py: 0 }} onClose={() => setErr(null)}>{err}</Alert>}

      {/* Stremio addon */}
      <Panel
        title="Stremio addon"
        description="Install once in Stremio. Streams are resolved from your own Usenet providers."
      >
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.5,
            pl: 1.25,
            pr: 0.25,
            py: 0.25,
            border: '1px solid',
            borderColor: 'divider',
            borderRadius: 2,
            bgcolor: '#0d1320',
          }}
        >
          <Typography
            title={cfg.addon}
            sx={{
              flex: 1,
              minWidth: 0,
              fontFamily: 'ui-monospace, monospace',
              fontSize: '0.72rem',
              color: 'text.secondary',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {cfg.addon}
          </Typography>
          <Tooltip title="Copy addon URL">
            <IconButton size="small" aria-label="Copy addon URL" onClick={() => void copyText(cfg.addon, 'Addon URL copied.')}>
              <ContentCopyIcon sx={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
        </Box>
        <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
          <Button
            size="small"
            variant="contained"
            startIcon={<OpenInNewIcon />}
            href={addonStremio}
          >
            Open in Stremio
          </Button>
          <Button size="small" variant="text" onClick={() => void copyText(cfg.addon, 'Addon URL copied.')}>
            Copy link
          </Button>
        </Stack>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1, lineHeight: 1.4 }}>
          Stremio requires HTTPS except on localhost. If the button does nothing, paste this URL into
          Stremio → Add-ons → Install from URL.
        </Typography>
      </Panel>

      {/* Providers */}
      <Panel
        title="Usenet providers"
        description={
          cfg.providers.length
            ? `${cfg.providers.length} configured · the accounts that supply articles`
            : 'The accounts that supply articles for playback.'
        }
        action={cfg.providers.length > 0 ? addButton('provider') : undefined}
      >
        {cfg.providers.length === 0 ? (
          <EmptyState
            icon={<DnsOutlinedIcon />}
            title="No Usenet providers yet"
            hint="Add the Usenet account that will download articles for playback."
            action={<Button size="small" variant="contained" startIcon={<AddIcon />} onClick={openAddProvider}>Add provider</Button>}
          />
        ) : (
          <List dense disablePadding sx={{ mx: -1.5, mb: -1.5 }}>
            {cfg.providers.map((p, i) => (
              <ListItem
                key={p.id}
                divider={i < cfg.providers.length - 1}
                sx={{ px: 1.5, py: 1.1, alignItems: 'flex-start' }}
              >
                <Avatar
                  variant="rounded"
                  sx={{
                    width: 34, height: 34, mt: 0.15,
                    bgcolor: 'rgba(124,156,255,0.14)', color: 'primary.main',
                    fontSize: '0.84rem', fontWeight: 700,
                  }}
                >
                  {initial(providerLabel(p))}
                </Avatar>
                <Box sx={{ flex: 1, minWidth: 0, ml: 1.25 }}>
                  <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', minWidth: 0 }}>
                    <Typography variant="body2" fontWeight={700} noWrap sx={{ minWidth: 0 }}>
                      {providerLabel(p)}
                    </Typography>
                    {p.isBackup && <Chip size="small" label="Backup" variant="outlined" sx={{ flexShrink: 0 }} />}
                  </Stack>
                  <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block' }}>
                    {p.host}:{p.port} · {p.maxConnections} conn · {p.tls ? 'TLS' : 'Plain'}
                  </Typography>
                  <TestBadge s={testStatus[`provider:${p.id}`]} />
                </Box>
                <IconButton
                  size="small"
                  edge="end"
                  aria-label={`Actions for ${providerLabel(p)}`}
                  onClick={(e) => setMenu({ kind: 'provider', id: p.id, anchor: e.currentTarget })}
                  sx={{ mt: -0.5, mr: -0.75 }}
                >
                  <MoreVertIcon fontSize="small" />
                </IconButton>
              </ListItem>
            ))}
          </List>
        )}
      </Panel>

      {/* Indexers */}
      <Panel
        title="Indexers"
        description="Newznab-compatible sources, including Prowlarr and NZBHydra2."
        action={cfg.indexers.length > 0 ? addButton('indexer') : undefined}
      >
        {cfg.indexers.length === 0 ? (
          <EmptyState
            icon={<LinkOutlinedIcon />}
            title="No indexers yet"
            hint="Add a Newznab indexer so the addon can find releases to stream."
            action={<Button size="small" variant="contained" startIcon={<AddIcon />} onClick={openAddIndexer}>Add indexer</Button>}
          />
        ) : (
          <List dense disablePadding sx={{ mx: -1.5, mb: -1.5 }}>
            {cfg.indexers.map((it, i) => (
              <ListItem
                key={it.id}
                divider={i < cfg.indexers.length - 1}
                sx={{ px: 1.5, py: 1.1, alignItems: 'flex-start' }}
              >
                <Avatar
                  variant="rounded"
                  sx={{
                    width: 34, height: 34, mt: 0.15,
                    bgcolor: 'rgba(94,224,160,0.12)', color: 'secondary.main',
                    fontSize: '0.84rem', fontWeight: 700,
                  }}
                >
                  {initial(indexerLabel(it))}
                </Avatar>
                <Box sx={{ flex: 1, minWidth: 0, ml: 1.25 }}>
                  <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', minWidth: 0 }}>
                    <Typography variant="body2" fontWeight={700} noWrap sx={{ minWidth: 0 }}>
                      {indexerLabel(it)}
                    </Typography>
                    {it.hasKey && <Chip size="small" label="Key saved" variant="outlined" sx={{ flexShrink: 0 }} />}
                  </Stack>
                  <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block' }} title={it.url}>
                    {it.url}
                  </Typography>
                  <TestBadge s={testStatus[`indexer:${it.id}`]} />
                </Box>
                <IconButton
                  size="small"
                  edge="end"
                  aria-label={`Actions for ${indexerLabel(it)}`}
                  onClick={(e) => setMenu({ kind: 'indexer', id: it.id, anchor: e.currentTarget })}
                  sx={{ mt: -0.5, mr: -0.75 }}
                >
                  <MoreVertIcon fontSize="small" />
                </IconButton>
              </ListItem>
            ))}
          </List>
        )}
      </Panel>

      {/* Preferences */}
      <Panel title="Preferences" description="Limits used when the addon lists streams.">
        <Box className="grid-2xs">
          <TextField
            label="Largest file (GB)"
            type="number"
            value={maxSizeGB}
            onChange={(e) => setMaxSizeGB(e.target.value)}
            helperText="0 means no limit"
          />
          <TextField
            label="Streams per title"
            type="number"
            value={maxResults}
            onChange={(e) => setMaxResults(e.target.value)}
            helperText="1–60 results"
          />
        </Box>
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 1.25 }}>
          <Button variant="contained" onClick={() => void saveSettings()}>Save preferences</Button>
        </Box>
      </Panel>

      {/* Add / edit provider */}
      <Dialog open={providerOpen} onClose={closeProvider} fullWidth maxWidth="sm" fullScreen={fullScreen}>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
          {editingProvider ? 'Edit provider' : 'Add Usenet provider'}
          <IconButton size="small" aria-label="Close" onClick={closeProvider}>
            <CloseIcon fontSize="small" />
          </IconButton>
        </DialogTitle>
        <DialogContent dividers>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1.25 }}>
            Use the server and login details from your Usenet provider.
          </Typography>
          {formErr && <Alert severity="error" sx={{ mb: 1.25, py: 0 }}>{formErr}</Alert>}
          <Typography variant="overline" color="text.secondary" sx={{ display: 'block', fontSize: '0.62rem', mb: 0.25 }}>
            Server
          </Typography>
          <Box className="grid-2xs">
            <TextField
              label="Name"
              placeholder="Easynews"
              value={prov.name}
              onChange={(e) => setProv({ ...prov, name: e.target.value })}
              helperText="Shown on the dashboard. Defaults to the host."
              autoFocus
            />
            <TextField
              label="Host"
              placeholder="news.example.com"
              value={prov.host}
              onChange={(e) => setProv({ ...prov, host: e.target.value })}
            />
            <TextField
              label="Port"
              type="number"
              value={prov.port}
              onChange={(e) => setProv({ ...prov, port: e.target.value })}
              helperText="563 for TLS, 119 for plain"
            />
            <TextField
              label="Connections"
              type="number"
              value={prov.maxConnections}
              onChange={(e) => setProv({ ...prov, maxConnections: e.target.value })}
              helperText="Usually 1–100"
            />
          </Box>
          <Typography variant="overline" color="text.secondary" sx={{ display: 'block', fontSize: '0.62rem', mt: 0.5, mb: 0.25 }}>
            Login
          </Typography>
          <Box className="grid-2xs">
            <TextField
              label="Username"
              value={prov.username}
              onChange={(e) => setProv({ ...prov, username: e.target.value })}
              autoComplete="username"
            />
            <TextField
              label="Password"
              type="password"
              value={prov.password}
              placeholder={currentProvider?.hasPassword ? 'unchanged' : ''}
              onChange={(e) => setProv({ ...prov, password: e.target.value })}
              helperText={currentProvider?.hasPassword ? 'Leave blank to keep the current password' : 'Stored locally, never shown again'}
              autoComplete="current-password"
            />
          </Box>
          <Stack direction="row" spacing={2} sx={{ mt: 0.5, flexWrap: 'wrap' }}>
            <FormControlLabel
              sx={{ m: 0 }}
              control={<Checkbox size="small" checked={prov.tls} onChange={(e) => setProv({ ...prov, tls: e.target.checked })} />}
              label={<Typography variant="caption">Use TLS (recommended)</Typography>}
            />
            <FormControlLabel
              sx={{ m: 0 }}
              control={<Checkbox size="small" checked={prov.isBackup} onChange={(e) => setProv({ ...prov, isBackup: e.target.checked })} />}
              label={<Typography variant="caption">Backup only</Typography>}
            />
          </Stack>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
            Backup providers are used only when primary providers fail.
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 2.5, py: 1.5 }}>
          <Button onClick={closeProvider}>Cancel</Button>
          <Button variant="contained" onClick={() => void saveProvider()} disabled={saving}>
            {saving ? 'Saving…' : editingProvider ? 'Save changes' : 'Add provider'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Add / edit indexer */}
      <Dialog open={indexerOpen} onClose={closeIndexer} fullWidth maxWidth="sm" fullScreen={fullScreen}>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
          {editingIndexer ? 'Edit indexer' : 'Add indexer'}
          <IconButton size="small" aria-label="Close" onClick={closeIndexer}>
            <CloseIcon fontSize="small" />
          </IconButton>
        </DialogTitle>
        <DialogContent dividers>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1.25 }}>
            Any Newznab-compatible indexer, including Prowlarr and NZBHydra2.
          </Typography>
          {formErr && <Alert severity="error" sx={{ mb: 1.25, py: 0 }}>{formErr}</Alert>}
          <Typography variant="overline" color="text.secondary" sx={{ display: 'block', fontSize: '0.62rem', mb: 0.25 }}>
            Source
          </Typography>
          <Box className="grid-2xs">
            <TextField
              label="Name"
              placeholder="Prowlarr"
              value={idx.name}
              onChange={(e) => setIdx({ ...idx, name: e.target.value })}
              helperText="Shown on the dashboard. Defaults to the URL host."
              autoFocus
            />
            <TextField
              label="URL"
              type="url"
              placeholder="https://indexer.example/api"
              value={idx.url}
              onChange={(e) => setIdx({ ...idx, url: e.target.value })}
              helperText="Use the Newznab API URL"
            />
          </Box>
          <Typography variant="overline" color="text.secondary" sx={{ display: 'block', fontSize: '0.62rem', mt: 0.5, mb: 0.25 }}>
            Authentication
          </Typography>
          <TextField
            label="API key"
            type="password"
            value={idx.apiKey}
            placeholder={currentIndexer?.hasKey ? 'unchanged' : ''}
            onChange={(e) => setIdx({ ...idx, apiKey: e.target.value })}
            helperText={currentIndexer?.hasKey ? 'Leave blank to keep the current key' : 'Stored locally, never shown again'}
            autoComplete="off"
            fullWidth
          />
        </DialogContent>
        <DialogActions sx={{ px: 2.5, py: 1.5 }}>
          <Button onClick={closeIndexer}>Cancel</Button>
          <Button variant="contained" onClick={() => void saveIndexer()} disabled={saving}>
            {saving ? 'Saving…' : editingIndexer ? 'Save changes' : 'Add indexer'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Row actions */}
      <Menu anchorEl={menu?.anchor ?? null} open={!!menu} onClose={() => setMenu(null)}>
        <MenuItem
          onClick={() => {
            if (!menu) return;
            const target = menu;
            setMenu(null);
            void runTest(target.kind, target.id);
          }}
        >
          <PlayArrowIcon fontSize="small" sx={{ mr: 1 }} /> Test connection
        </MenuItem>
        <MenuItem
          onClick={() => {
            if (!menu) return;
            const target = menu;
            setMenu(null);
            if (target.kind === 'provider' && menuTarget) openEditProvider(menuTarget as Provider);
            if (target.kind === 'indexer' && menuTarget) openEditIndexer(menuTarget as Indexer);
          }}
        >
          <EditIcon fontSize="small" sx={{ mr: 1 }} /> Edit
        </MenuItem>
        <Divider />
        <MenuItem
          sx={{ color: 'error.main' }}
          onClick={() => {
            if (!menu) return;
            const target = menu;
            setMenu(null);
            if (!menuTarget) return;
            setConfirm({
              kind: target.kind,
              id: target.id,
              name: target.kind === 'provider' ? providerLabel(menuTarget as Provider) : indexerLabel(menuTarget as Indexer),
            });
          }}
        >
          <DeleteOutlineIcon fontSize="small" sx={{ mr: 1 }} /> Remove
        </MenuItem>
      </Menu>

      {/* Remove confirmation */}
      <Dialog open={!!confirm} onClose={() => setConfirm(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Remove {confirm?.kind === 'provider' ? 'provider' : 'indexer'}?</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            “{confirm?.name}” will be removed from this device. This cannot be undone.
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 2.5, pb: 2 }}>
          <Button onClick={() => setConfirm(null)}>Cancel</Button>
          <Button color="error" variant="contained" onClick={() => void removeTarget()}>Remove</Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        open={!!snack}
        autoHideDuration={3500}
        onClose={() => setSnack('')}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity="success" variant="filled" onClose={() => setSnack('')} sx={{ py: 0 }}>
          {snack}
        </Alert>
      </Snackbar>
    </Stack>
  );
}
