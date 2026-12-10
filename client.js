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
      const [pinging, setPinging] = React.useState(false);
      const [ping, setPing] = React.useState(null);
      const [pingError, setPingError] = React.useState(null);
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

      // Probe every mounted free pool through the proxy's own GET /ping, so the
      // report uses the same guard and deadlines as real traffic rather than a
      // browser-side guess.
      const runPing = async (pool) => {
        setPinging(true);
        setPingError(null);
        try {
          const qs = new URLSearchParams({ discover: '1' });
          if (pool) qs.set('pool', pool);
          const res = await fetch(`http://127.0.0.1:8787/ping?${qs.toString()}`, { cache: 'no-store' });
          const data = await res.json();
          if (!mounted.current) return;
          if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
          setPing(data);
        } catch (e) {
          if (mounted.current) setPingError(String(e.message || e));
        } finally {
          if (mounted.current) {
            setPinging(false);
            await refresh();
          }
        }
      };

      const healthy = state.status === 'ready';
      const data = state.data || {};
      // `free.pools` is the current shape; an older proxy only reports
      // `free.models`, which is rendered as one Numes pool so the tab keeps
      // working across a proxy upgrade.
      const pools = Array.isArray(data.free?.pools) && data.free.pools.length
        ? data.free.pools
        : [{ id: 'numes', label: 'Numes', models: data.free?.models || [], upstream: data.proxy?.upstream }];
      const pingByModel = new Map((ping?.results || []).map(r => [r.model, r]));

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
            h('h1', { style: { margin: 0, fontSize: '22px', fontWeight: 650 } }, 'Free Model Pools'),
            h('p', {
              style: { margin: '6px 0 0', color: 'var(--dsw-alias-text-secondary, #6b7280)', fontSize: '13px' },
            }, 'Zero-cost :free routing across Numes and OpenRouter, live discovery, and smart failover.'),
          ),
          h(Badge, { tone: healthy ? 'success' : 'danger' },
            healthy ? '● Proxy online' : '● Proxy offline'),
        ),

        h(Card, {},
          h('div', {
            style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '12px' },
          },
            h(Stat, { label: 'Models', value: healthy ? (data.free?.models?.length ?? '—') : '—' }),
            h(Stat, { label: 'Pools', value: healthy ? pools.length : '—' }),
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
          h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '8px', letterSpacing: '0.02em' } }, 'FREE POOLS'),
          healthy && pools.length
            ? pools.map(pool => h('div', {
                key: pool.id,
                style: { marginBottom: '12px' },
              },
                h('div', {
                  style: {
                    display: 'flex', alignItems: 'center', gap: '8px',
                    justifyContent: 'space-between', marginBottom: '6px',
                  },
                },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                    h('span', { style: { fontSize: '13px', fontWeight: 600 } }, pool.label || pool.id),
                    h(Badge, { tone: 'success' }, `$0 · ${(pool.models || []).length}`),
                    pool.pinned ? h(Badge, { tone: 'warn' }, 'pinned') : null,
                  ),
                  h(Button, {
                    onClick: () => runPing(pool.id),
                    title: `Probe every ${pool.label || pool.id} free model`,
                  }, pinging ? '…' : 'Ping'),
                ),
                h('div', {
                  style: { fontSize: '11px', color: 'var(--dsw-alias-text-secondary, #6b7280)', marginBottom: '6px' },
                }, pool.upstream || ''),
                (pool.models || []).length
                  ? h('div', { style: { display: 'grid', gridTemplateColumns: '1fr auto', gap: '8px', alignItems: 'center' } },
                      pool.models.map((id) => h(React.Fragment, { key: id },
                        h('div', {
                          style: {
                            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                            fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          },
                          title: id,
                        },
                          id,
                          h('span', {
                            style: { marginLeft: '8px', fontSize: '11px', color: 'var(--dsw-alias-text-secondary, #6b7280)' },
                          }, describePing(pingByModel.get(id))),
                        ),
                        h(Button, {
                          primary: false,
                          onClick: () => forceModel(id),
                          title: 'Make this the sticky model',
                        }, busy ? '...' : 'Pin'),
                      )),
                    )
                  : h('div', { style: { color: 'var(--dsw-alias-text-secondary, #6b7280)', fontSize: '13px' } },
                      state.status === 'loading' ? 'Loading…' : 'No :free models discovered yet.'),
              ))
            : h('div', { style: { color: 'var(--dsw-alias-text-secondary, #6b7280)', fontSize: '13px' } },
                state.status === 'loading' ? 'Loading…' : 'No :free models discovered yet.'),
        ),

        (ping || pingError) && h(Card, {},
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              gap: '12px', marginBottom: '8px',
            },
          },
            h('div', { style: { fontSize: '13px', fontWeight: 600, letterSpacing: '0.02em' } }, 'PING RESULT'),
            ping && h(Badge, { tone: ping.ok ? 'success' : 'warn' },
              `${ping.responded?.length ?? 0}/${ping.checked ?? 0} answered`),
          ),
          pingError && h('div', { style: { color: '#dc2626', fontSize: '13px' } }, `Ping failed: ${pingError}`),
          ping && (ping.results || []).map(r => h(Row, {
            key: r.model,
            label: `${r.pool || 'numes'} · ${r.model}`,
            value: r.ok ? `${r.latencyMs} ms` : `failed ${r.status || ''} ${r.error ? String(r.error).slice(0, 60) : ''}`,
            mono: true,
          })),
          ping && h('p', {
            style: { margin: '8px 0 0', fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #6b7280)' },
          }, `Checked ${ping.checked} of ${ping.total} in ${ping.durationMs} ms · each probe is one 1-token completion, so a failed probe costs nothing.`),
        ),

        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '14px' } },
          h(Button, { primary: true, onClick: refresh }, 'Refresh status'),
          h(Button, { onClick: () => runPing(null) }, pinging ? 'Pinging…' : 'Ping all free models'),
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

    /**
     * One-line verdict for a model row under a ping result: silence before the
     * first probe, then either the measured latency or the failure status.
     */
    function describePing(row) {
      if (!row) return '';
      if (row.ok) return `· ${row.latencyMs} ms`;
      return `· ${row.status ? `HTTP ${row.status}` : 'no answer'}`;
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'numes-free',
          order: 40,
          label: 'Free Model Pools',
        }, NumesSettings));
      },
    };
  },
});
