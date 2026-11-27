import React, { useEffect, Suspense, lazy } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from './store/authStore';
import { LoginPage } from './pages/LoginPage';
import { GamePage } from './pages/GamePage';
import { getSocket } from './services/socket';

// Error boundary — catches extension-injected DOM conflicts and other runtime errors
class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen flex items-center justify-center p-6" style={{ background: '#0b1120' }}>
          <div className="text-center">
            <div className="text-red-400 text-sm mb-3">Something went wrong. Please refresh.</div>
            <button onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-xl text-sm font-semibold"
              style={{ background: '#fbbf24', color: '#111' }}>
              Refresh
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// User layout + pages
import { UserLayout } from './components/UserLayout';
const UserDashboard   = lazy(() => import('./pages/user/UserDashboard').then(m => ({ default: m.UserDashboard })));
const PlayBingo       = lazy(() => import('./pages/user/PlayBingo').then(m => ({ default: m.PlayBingo })));
const MyCartelas      = lazy(() => import('./pages/user/MyCartelas').then(m => ({ default: m.MyCartelas })));
const BalanceHistory  = lazy(() => import('./pages/user/BalanceHistory').then(m => ({ default: m.BalanceHistory })));
const OwnerDashboard  = lazy(() => import('./pages/user/OwnerDashboard').then(m => ({ default: m.OwnerDashboard })));
const Settings        = lazy(() => import('./pages/user/Settings').then(m => ({ default: m.Settings })));
const NewGame         = lazy(() => import('./pages/user/NewGame').then(m => ({ default: m.NewGame })));

// Admin layout + pages
import { AdminLayout } from './components/AdminLayout';
const AdminOverview      = lazy(() => import('./pages/admin/AdminOverview').then(m => ({ default: m.AdminOverview })));
const UserManagement     = lazy(() => import('./pages/admin/UserManagement').then(m => ({ default: m.UserManagement })));
const UserDetail         = lazy(() => import('./pages/admin/UserDetail').then(m => ({ default: m.UserDetail })));
const CartelaManagement  = lazy(() => import('./pages/admin/CartelaManagement').then(m => ({ default: m.CartelaManagement })));
const PackageManagement  = lazy(() => import('./pages/admin/PackageManagement').then(m => ({ default: m.PackageManagement })));
const AdminBalancePage   = lazy(() => import('./pages/admin/AdminBalancePage').then(m => ({ default: m.AdminBalancePage })));
const WinDetector        = lazy(() => import('./pages/admin/WinDetector').then(m => ({ default: m.WinDetector })));
const PatternConfig      = lazy(() => import('./pages/admin/PatternConfig').then(m => ({ default: m.PatternConfig })));

const PageFallback = () => (
  <div className="flex items-center justify-center h-40 text-gray-400 text-sm">Loading…</div>
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 30 * 1000,      // 30s — don't refetch if data is fresh
      refetchOnWindowFocus: false, // don't hammer server on tab switch
      networkMode: 'always',
    },
    mutations: {
      networkMode: 'always',
    },
  },
});

const CLIENT_VERSION = import.meta.env.VITE_APP_VERSION || '2.0.2';
let versionRetryAfter = 0;

const UpdateRequired: React.FC = () => {
  const [updating, setUpdating] = React.useState(false);
  const [progress, setProgress] = React.useState(0);

  const updateClient = async () => {
    setUpdating(true);
    setProgress(20);
    try {
      setProgress(50);
      const cacheNames = await caches.keys();
      await Promise.all(cacheNames.map((name) => caches.delete(name)));
      setProgress(80);
      const registration = await navigator.serviceWorker?.getRegistration();
      await registration?.unregister();
      // Mark that we've updated so the version check passes after reload
      localStorage.setItem('app_version_ack', CLIENT_VERSION);
      setProgress(100);
    } finally {
      setTimeout(() => window.location.reload(), 400);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center px-6" 
      style={{ 
        background: 'linear-gradient(135deg, #0a1220 0%, #1a1f35 100%)',
        backdropFilter: 'blur(10px)'
      }}>
      <div className="w-full max-w-md text-center">
        {/* Animated logo */}
        <div className="relative mb-8">
          <div className="absolute inset-0 animate-ping opacity-20">
            <div className="w-20 h-20 rounded-2xl bg-gradient-to-br from-yellow-400 to-orange-500 mx-auto" />
          </div>
          <div className="relative w-20 h-20 rounded-2xl bg-gradient-to-br from-yellow-400 to-orange-500 flex items-center justify-center mx-auto overflow-hidden shadow-2xl"
            style={{ boxShadow: '0 0 60px rgba(251,191,36,0.4)' }}>
            <img src="/icons/logo.png" alt="Fidel Bingo" className="w-full h-full object-contain" />
          </div>
        </div>

        {/* Title with pulse animation */}
        <h1 className="text-white text-2xl font-bold mb-3 animate-pulse">
          Update Required
        </h1>
        
        <p className="text-gray-400 text-sm mb-2">
          A new version of Fidel Bingo is available.
        </p>
        <p className="text-yellow-400 text-xs font-semibold mb-8">
          ⚠️ You must update to continue using the app
        </p>

        {/* Update button */}
        <button 
          onClick={updateClient} 
          disabled={updating}
          className="w-full px-6 py-4 rounded-xl text-base font-bold shadow-xl transform transition-all hover:scale-105 disabled:hover:scale-100 disabled:opacity-90"
          style={{ 
            background: updating 
              ? 'linear-gradient(90deg, #f59e0b, #fbbf24)' 
              : 'linear-gradient(90deg, #fbbf24, #f59e0b)',
            color: '#111',
            boxShadow: '0 8px 32px rgba(251,191,36,0.3)'
          }}>
          {updating ? (
            <div className="flex items-center justify-center gap-3">
              <div className="w-5 h-5 rounded-full border-2 border-gray-800/30 border-t-gray-800 animate-spin" />
              <span>Updating... {progress}%</span>
            </div>
          ) : (
            <div className="flex items-center justify-center gap-2">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
              </svg>
              Update Now
            </div>
          )}
        </button>

        {/* Progress bar */}
        {updating && (
          <div className="mt-6">
            <div className="h-2 rounded-full overflow-hidden" style={{ background: 'rgba(255,255,255,0.1)' }}>
              <div 
                className="h-full rounded-full transition-all duration-500"
                style={{
                  width: `${progress}%`,
                  background: 'linear-gradient(90deg, #f59e0b, #fbbf24)',
                  boxShadow: '0 0 8px rgba(251,191,36,0.5)'
                }}
              />
            </div>
            <p className="text-xs text-gray-500 mt-2">
              Please wait, don't close this window...
            </p>
          </div>
        )}

        {/* Info */}
        <div className="mt-8 pt-6 border-t border-white/10">
          <p className="text-xs text-gray-600 mb-2">
            This ensures you have the latest features and bug fixes
          </p>
          <div className="flex items-center justify-center gap-2 text-xs text-gray-700">
            <div className="w-1.5 h-1.5 rounded-full bg-yellow-400/40" />
            <span>System will restart automatically</span>
          </div>
        </div>
      </div>
    </div>
  );
};

const Splash: React.FC = () => (
  <div className="min-h-screen flex items-center justify-center" style={{ background: '#0a1220' }}>
    <div className="text-center">
      <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-yellow-400 to-orange-500 flex items-center justify-center mx-auto mb-4 overflow-hidden">
        <img src="/icons/logo.png" alt="Fidel Bingo" className="w-full h-full object-contain" />
      </div>
      <div className="w-6 h-6 rounded-full border-2 border-yellow-400/30 border-t-yellow-400 animate-spin mx-auto" />
    </div>
  </div>
);

const ProtectedRoute: React.FC<{ children: React.ReactNode; adminOnly?: boolean }> = ({ children, adminOnly }) => {
  const { user, initialized } = useAuthStore();

  if (!initialized && !user) return <Splash />;
  if (!user) return <Navigate to="/login" replace />;
  if (adminOnly && user.role !== 'admin' && user.role !== 'agent') return <Navigate to="/dashboard" replace />;
  if (!adminOnly && (user.role === 'admin' || user.role === 'agent')) return <Navigate to="/admin" replace />;

  return <>{children}</>;
};

// Inner component — lives inside QueryClientProvider so useQueryClient works
const AppRoutes: React.FC = () => {
  const { fetchMe } = useAuthStore();
  const qc = useQueryClient();
  const fetchedRef = React.useRef(false);
  const [updateRequired, setUpdateRequired] = React.useState(false);
  const [versionChecked, setVersionChecked] = React.useState(false);

  // Check for version updates — runs on mount and every 30 seconds
  const checkVersion = React.useCallback(async () => {
    try {
      if (!navigator.onLine) return false;
      if (Date.now() < versionRetryAfter) return false;

      const response = await fetch(
        `${(import.meta.env.VITE_API_URL || 'https://fidel-bingo.onrender.com/api')}/version`,
        { cache: 'no-store' }
      );
      
      if (response.ok) {
        const { version } = await response.json();
        console.log('[version] Client:', CLIENT_VERSION, 'Server:', version);

        // Already acknowledged this version after an update — don't block
        const acked = localStorage.getItem('app_version_ack');
        if (acked === version) return false;
        
        if (version && version !== CLIENT_VERSION) {
          console.log('[version] Update required!');
          setUpdateRequired(true);
          return true;
        }
      }
    } catch (err) {
      versionRetryAfter = Date.now() + 60_000;
      console.warn('[version] Check failed:', err);
    }
    return false;
  }, []);

  // Also trigger update screen when SW detects a waiting update
  useEffect(() => {
    const handler = () => setUpdateRequired(true);
    window.addEventListener('sw-update-available', handler);
    return () => window.removeEventListener('sw-update-available', handler);
  }, []);

  useEffect(() => {
    fetchedRef.current = true;
    
    const initialize = async () => {
      const needsUpdate = await checkVersion();

      if (!needsUpdate) {
        fetchMe();
        const token = localStorage.getItem('access_token');
        if (token) getSocket(token);
        import('./services/sync').then(({ startPeriodicSync }) => startPeriodicSync());
        if (navigator.onLine) {
          import('./services/sync').then(({ syncWhenOnline }) => setTimeout(syncWhenOnline, 2000));
        }
      }

      // Auto-download sounds for the current voice setting upon login/initialization
      if (useAuthStore.getState().user) {
        import('./services/db').then(async ({ downloadVoiceSounds }) => {
          const { useGameSettings } = await import('./store/gameSettingsStore');
          const voice = useGameSettings.getState().voice || 'boy sound';
          downloadVoiceSounds(voice).catch(() => {});
        });
      }

      setVersionChecked(true);
    };
    
    initialize();
  }, [checkVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // Continuous version checking every 30 seconds — stops once update is triggered
  useEffect(() => {
    if (updateRequired) return;
    const interval = setInterval(() => { checkVersion(); }, 30_000);
    return () => clearInterval(interval);
  }, [checkVersion, updateRequired]);

  // Keep Render backend alive — ping /health every 10 min to prevent cold starts
  useEffect(() => {
    const BACKEND = (import.meta.env.VITE_API_URL || 'https://fidel-bingo.onrender.com/api').replace('/api', '');
    const ping = () => fetch(`${BACKEND}/health`, { method: 'GET' }).catch(() => {});
    ping();
    const id = setInterval(ping, 10 * 60 * 1000);
    return () => clearInterval(id);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const handler = () => { qc.invalidateQueries(); };
    window.addEventListener('cache-refreshed', handler);
    return () => window.removeEventListener('cache-refreshed', handler);
  }, [qc]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!versionChecked) return <Splash />;
  if (updateRequired) return <UpdateRequired />;

  return (
    <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <Suspense fallback={<PageFallback />}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/game/:gameId" element={<ProtectedRoute><GamePage /></ProtectedRoute>} />

          {/* Player section — all under UserLayout */}
          <Route element={<ProtectedRoute><UserLayout /></ProtectedRoute>}>
            <Route path="/dashboard" element={<UserDashboard />} />
            <Route path="/play" element={<PlayBingo />} />
            <Route path="/new-game" element={<NewGame />} />
            <Route path="/cartelas" element={<MyCartelas />} />
            <Route path="/balance" element={<BalanceHistory />} />
            <Route path="/owner" element={<OwnerDashboard />} />
            <Route path="/settings" element={<Settings />} />
          </Route>

          {/* Admin section */}
          <Route path="/admin" element={<ProtectedRoute adminOnly><AdminLayout /></ProtectedRoute>}>
            <Route index element={<AdminOverview />} />
            <Route path="users" element={<UserManagement />} />
            <Route path="users/:id" element={<UserDetail />} />
            <Route path="cartelas" element={<CartelaManagement />} />
            <Route path="packages" element={<PackageManagement />} />
            <Route path="balance" element={<AdminBalancePage />} />
            <Route path="win-detector" element={<WinDetector />} />
            <Route path="pattern-config" element={<PatternConfig />} />
          </Route>

          <Route path="*" element={<Navigate to="/play" replace />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
};

const App: React.FC = () => (
  <ErrorBoundary>
    <QueryClientProvider client={queryClient}>
      <AppRoutes />
    </QueryClientProvider>
  </ErrorBoundary>
);

export default App;
