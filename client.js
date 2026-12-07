window.__ModuleLoader__.load({
  id: 'numes-deepseek-harness',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'numesFree';

    // Design tokens
    const THEME = {
      primary: '#8b5cf6',
      primaryHover: '#7c3aed',
      success: '#10b981',
      warning: '#f59e0b',
      danger: '#ef4444',
      muted: '#6b7280',
    };

    const Card = ({ children, style }) => (
      h('div', {
        style: {
          background: 'var(--dsw-alias-surface-2, rgba(127,127,127,0.06))',
          border: '1px solid var(--dsw-alias-border, rgba(127,127,127,0.18))',
          borderRadius: '10px',
          padding: '16px 18px',
          marginBottom: '14px',
          ...style,
        },
      }, children)
    );

    const Row = ({ label, value, mono }) => (
      h('div', {
        style: {
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          padding: '8px 0', borderBottom: '1px dashed var(--dsw-alias-border, rgba(127,127,127,0.15))',
          gap: '16px', fontSize: '13px',
        },
      },
        h('span', { style: { color: 'var(--dsw-alias-text-secondary, #6b7280)' } }, label),
        h('span', {
          style: {
            fontFamily: mono ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : 'inherit',
            color: 'var(--dsw-alias-text, currentColor)',
            textAlign: 'right', wordBreak: 'break-all',
          },
        }, value),
      )
    );

    const Badge = ({ tone = 'success', children }) => (
      h('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: '4px',
          padding: '2px 8px', borderRadius: '999px', fontSize: '12px',
          background: tone === 'success' ? 'rgba(16,185,129,0.12)'
                    : tone === 'warn' ? 'rgba(245,158,11,0.12)'
                    : tone === 'danger' ? 'rgba(239,68,68,0.12)'
                    : 'rgba(107,114,128,0.12)',
          color: tone === 'success' ? '#059669' : tone === 'warn' ? '#d97706' : tone === 'danger' ? '#dc2626' : '#4b5563',
        },
      }, children)
    );

    const Button = ({ children, onClick, primary, title }) => (
      h('button', {
        onClick, title,
        style: {
          padding: '8px 14px', borderRadius: '8px', cursor: 'pointer',
          border: primary ? 'none' : '1px solid var(--dsw-alias-border, rgba(127,127,127,0.3))',
          background: primary ? THEME.primary : 'transparent',
          color: primary ? '#fff' : 'var(--dsw-alias-text, inherit)',
          fontSize: '13px', fontWeight: 500,
          transition: 'opacity 120ms ease',
        },
      }, children)
    );

    function NumesSettings() {
      const [state, setState] = React.useState({ status: 'loading', error: null });
      const [busy, setBusy] = React.useState(false);
      const [lastCheck, setLastCheck] = React.useState(null);
      const [copied, setCopied] = React.useState(null);
      const mounted = React.useRef(true);
      React.useEffect(() => () => { mounted.current = false; }, []);

      const refresh = React.useCallback(async () => {
        try {
          const res = await fetch('http://127.0.0.1:8787/status', { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (!mounted.current) return;
          setState({ status: 'ready', data, error: null });
          setLastCheck(new Date());
        } catch (e) {
          if (!mounted.current) return;
          setState({ status: 'error', error: String(e.message || e) });
          setLastCheck(new Date());
        }
      }, []);

      React.useEffect(() => {
        refresh();
        const timer = setInterval(refresh, 5000);
        return () => clearInterval(timer);
      }, [refresh]);

      const forceModel = async (id) => {
        if (!id) return;
        setBusy(true);
        try {
          const res = await fetch('http://127.0.0.1:8787/v1/models', { cache: 'no-store' });
          const m = await res.json();
          if (!mounted.current) return;
          if (!Array.isArray(m.data) || !m.data.length) throw new Error('no models returned');
          const target = m.data.find(x => x.id === id)?.id || m.data[0].id;
          // send a minimal request to let proxy report lastGood; no user content.
          await fetch('http://127.0.0.1:8787/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Numes-Force-Model': target },
            body: JSON.stringify({ model: target, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
          }).catch(() => {});
          await refresh();
        } catch (e) {
          if (mounted.current) setState(s => ({ ...s, error: String(e.message || e) }));
        } finally {
          if (mounted.current) setBusy(false);
        }
      };

      const copy = async (text) => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(text);
          setTimeout(() => mounted.current && setCopied(null), 1500);
        } catch {}
      };

      const healthy = state.status === 'ready';
      const data = state.data || {};

      return h('div', {
        style: {
          padding: '24px',
          maxWidth: '800px',
          fontFamily: 'var(--dsw-alias-font-family, system-ui, sans-serif)',
          color: 'var(--dsw-alias-text, inherit)',
        },
      },
        h('div', {
          style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '6px' },
        },
          h('div', {},
            h('h1', { style: { margin: 0, fontSize: '22px', fontWeight: 650 } }, 'Numes Free Models Proxy'),
            h('p', {
              style: { margin: '6px 0 0', color: 'var(--dsw-alias-text-secondary, #6b7280)', fontSize: '13px' },
            }, 'Zero-cost :free routing, live discovery, and smart failover.'),
          ),
          h(Badge, { tone: healthy ? 'success' : 'danger' },
            healthy ? '● Proxy online' : '● Proxy offline'),
        ),

        h(Card, {},
          h('div', {
            style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '12px' },
          },
            h(Stat, { label: 'Models', value: healthy ? (data.free?.models?.length ?? '—') : '—' }),
            h(Stat, { label: 'Successes', value: data.stats?.successes ?? '—' }),
            h(Stat, { label: 'Failovers', value: data.stats?.failovers ?? '—' }),
            h(Stat, { label: 'Retries', value: data.stats?.retries ?? '—' }),
          ),
        ),

        h(Card, {},
          h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '8px', letterSpacing: '0.02em' } }, 'ROUTING'),
          h(Row, { label: 'Upstream', value: data.proxy?.upstream || 'https://api.numes.ai/api/v1', mono: true }),
          h(Row, { label: 'Listen', value: `${data.proxy?.host || '127.0.0.1'}:${data.proxy?.port || 8787}`, mono: true }),
          h(Row, { label: 'Guard', value: data.free?.guard || ':free + max_price {0,0}', mono: true }),
          h(Row, { label: 'Discovered', value: data.free?.discoveredAt ? new Date(data.free.discoveredAt).toLocaleTimeString() : '—' }),
          h(Row, { label: 'Last good model', value: data.free?.lastGood || 'none yet', mono: true }),
          h(Row, { label: 'Retry backoff', value: (data.retry?.backoffMs || []).map(n => `${Math.round(n / 1000)}s`).join(' → ') || '—' }),
        ),

        h(Card, {},
          h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '8px', letterSpacing: '0.02em' } }, 'FREE MODELS'),
          healthy && Array.isArray(data.free?.models) && data.free.models.length
            ? h('div', { style: { display: 'grid', gridTemplateColumns: '1fr auto', gap: '8px', alignItems: 'center' } },
                data.free.models.map((id) => h(React.Fragment, { key: id },
                  h('div', {
                    style: {
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                      fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    },
                  }, id),
                  h(Button, {
                    primary: false,
                    onClick: () => forceModel(id),
                    title: 'Make this the sticky model',
                  }, busy ? '...' : 'Pin'),
                )),
              )
            : h('div', { style: { color: 'var(--dsw-alias-text-secondary, #6b7280)', fontSize: '13px' } },
                state.status === 'loading' ? 'Loading…' : 'No :free models discovered yet.'),
        ),

        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '14px' } },
          h(Button, { primary: true, onClick: refresh }, 'Refresh status'),
          h(Button, {
            onClick: () => copy('dsh plugin --profile desktop add github:wwewtech/numes-deepseek-harness'),
          }, copied === 'dsh plugin --profile desktop add github:wwewtech/numes-deepseek-harness' ? 'Copied!' : 'Copy install command'),
          h(Button, {
            onClick: () => copy('node tools/numes-free-failover.mjs'),
          }, copied === 'node tools/numes-free-failover.mjs' ? 'Copied!' : 'Copy proxy command'),
          h(Button, {
            onClick: () => copy('http://127.0.0.1:8787/v1'),
          }, copied === 'http://127.0.0.1:8787/v1' ? 'Copied!' : 'Copy base URL'),
        ),

        h(Card, { style: { marginBottom: 0 } },
          h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '8px', letterSpacing: '0.02em' } }, 'QUICK ACTIONS'),
          h(Row, { label: 'Last check', value: lastCheck ? lastCheck.toLocaleTimeString() : '—' }),
          h(Row, { label: 'Auto refresh', value: 'every 5s' }),
          h(Row, { label: 'Zero-cost guarantee', value: ':free suffix + max_price {0,0}' }),
          state.error && h('p', {
            style: { margin: '8px 0 0', color: '#dc2626', fontSize: '13px' },
          }, `Error: ${state.error}`),
        ),

        h('p', {
          style: { marginTop: '16px', fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #6b7280)' },
        },
          'Tip: keep `', h('code', {}, 'node tools/numes-free-failover.mjs'),
          '` running so this page can reach the proxy at 127.0.0.1:8787.'),
      );
    }

    function Stat({ label, value }) {
      return h('div', {
        style: {
          padding: '8px 12px', borderRadius: '8px',
          background: 'var(--dsw-alias-surface-3, rgba(127,127,127,0.05))',
          border: '1px solid var(--dsw-alias-border, rgba(127,127,127,0.12))',
        },
      },
        h('div', { style: { fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--dsw-alias-text-secondary, #6b7280)' } }, label),
        h('div', { style: { fontSize: '20px', fontWeight: 650, marginTop: '2px' } }, String(value)),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'numes-free',
          order: 40,
          label: 'Numes Free',
        }, NumesSettings));
      },
    };
  },
});
