import { createTheme } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import { ThemeProvider as MuiThemeProvider } from '@mui/material/styles';
import type { ReactNode } from 'react';

/** Dark, Usenet-streamer branded, *compact* theme (AIOStreams-style density). */
export const theme = createTheme({
  palette: {
    mode: 'dark',
    primary: { main: '#7c9cff' },
    secondary: { main: '#5ee0a0' },
    background: { default: '#0b0f17', paper: '#141b29' },
    text: { primary: '#e8edf7', secondary: '#94a1bd' },
    divider: '#243049',
    error: { main: '#ff8d8d' },
  },
  shape: { borderRadius: 12 },
  spacing: 8,
  typography: {
    fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Inter, Arial, sans-serif',
    fontSize: 14,
    h1: { fontSize: '1.25rem', fontWeight: 700, letterSpacing: '-0.02em' },
    h2: { fontSize: '0.92rem', fontWeight: 650 },
    h3: { fontSize: '1.375rem', fontWeight: 700, letterSpacing: '-0.02em' }, // ~text-2xl
    h4: { fontSize: '1.125rem', fontWeight: 700 },
    h5: { fontSize: '1rem', fontWeight: 650 },
    h6: { fontSize: '0.92rem', fontWeight: 650 },
    subtitle1: { fontSize: '0.92rem', fontWeight: 650 },
    subtitle2: { fontSize: '0.82rem', fontWeight: 650 },
    body1: { fontSize: '0.86rem' },
    body2: { fontSize: '0.78rem' },
    caption: { fontSize: '0.7rem', color: '#94a1bd' },
    button: { fontSize: '0.82rem', textTransform: 'none', fontWeight: 650 },
    overline: { fontSize: '0.68rem', letterSpacing: '0.08em', fontWeight: 700, textTransform: 'uppercase' },
  },
  components: {
    MuiCard: { styleOverrides: { root: { backgroundImage: 'none', border: '1px solid #243049' } } },
    MuiPaper: { styleOverrides: { root: { backgroundImage: 'none' } } },
    MuiButton: { defaultProps: { disableElevation: true }, styleOverrides: { root: { minHeight: 38, padding: '6px 14px', borderRadius: 10 } } },
    MuiButtonBase: { styleOverrides: { root: { minHeight: 38 } } },
    MuiTextField: { defaultProps: { size: 'small', margin: 'dense' } },
    MuiOutlinedInput: { styleOverrides: { root: { borderRadius: 10, backgroundColor: '#0d1320' }, input: { padding: '9px 12px', fontSize: '0.86rem' } } },
    MuiInputLabel: { styleOverrides: { root: { fontSize: '0.78rem' } } },
    MuiChip: { styleOverrides: { root: { height: 22, fontSize: '0.68rem' } } },
  },
});

/** MUI ThemeProvider + CssBaseline + brand background. */
export function ThemeProvider({ children }: { children?: ReactNode }) {
  return (
    <MuiThemeProvider theme={theme}>
      <CssBaseline />
      {children}
    </MuiThemeProvider>
  );
}

export default theme;
