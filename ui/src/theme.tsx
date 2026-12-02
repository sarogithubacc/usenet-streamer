import { createTheme } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import { ThemeProvider as MuiThemeProvider } from '@mui/material/styles';
import type { ReactNode } from 'react';

/** Dark, Usenet-streamer branded theme (ported from the vanilla UI palette). */
export const theme = createTheme({
  palette: {
    mode: 'dark',
    primary: { main: '#7c9cff' },
    secondary: { main: '#5ee0a0' },
    background: { default: '#0b0f17', paper: '#141b29' },
    text: { primary: '#e8edf7', secondary: '#94a1bd' },
    divider: '#243049',
  },
  shape: { borderRadius: 16 },
  typography: {
    fontFamily:
      'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Inter, Arial, sans-serif',
  },
});

/** MUI ThemeProvider + CssBaseline + brand background. */
export function ThemeProvider({ children, theme: t, ...rest }: { children?: ReactNode; theme?: typeof theme }) {
  return (
    <MuiThemeProvider theme={t ?? theme} {...rest}>
      <CssBaseline />
      {children}
    </MuiThemeProvider>
  );
}

export default theme;
