import React, { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import type { OutboxStats, Order, OutboxEvent, PollCycleResult } from '../../shared/types.js';
import { DEFAULT_RETRY_POLICY } from '../../shared/outbox-logic.js';
import { fetchStats, fetchOrders, fetchOutboxEvents, isDemoMode, triggerPoll } from './services/index.js';
import { initializeWorkspace, subscribeWorkspace, workspaceState } from './local/deadLetterWorkspace.js';
import { DemoBanner } from './components/DemoBanner.js';
import { Header } from './components/Header.js';
import { Pipeline } from './components/Pipeline.js';
import { OrdersPanel } from './components/OrdersPanel.js';
import { ConsumerFleet } from './components/ConsumerFleet.js';
import { FaultSimulator } from './components/FaultSimulator.js';
import { DeadLetterInspector } from './components/DeadLetterInspector.js';
import { DeadLetterWorkbench } from './components/DeadLetterWorkbench.js';
import { RetryPlanner } from './components/RetryPlanner.js';
import { WorkspaceBar } from './components/WorkspaceBar.js';
import { WorkspaceHeader } from './components/WorkspaceHeader.js';
import './App.css';

export const REFRESH_INTERVAL_MS = 2500;

export const App: React.FC = () => {
  const [stats, setStats] = useState<OutboxStats | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [events, setEvents] = useState<OutboxEvent[]>([]);
  const [lastCycle, setLastCycle] = useState<PollCycleResult | null>(null);
  const [isPolling, setIsPolling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  // The Pages build keeps your own dead letters in this browser; the console and the sample demo are unchanged.
  const workspace = useSyncExternalStore(subscribeWorkspace, workspaceState, workspaceState);
  const inWorkspace = isDemoMode && workspace.mode === 'workspace';
  const [importOpen, setImportOpen] = useState(false);

  useEffect(() => {
    if (isDemoMode) void initializeWorkspace().catch(() => undefined);
  }, []);

  const main = useRef<HTMLElement>(null);

  const loadData = useCallback(async () => {
    try {
      const [statsData, ordersData, eventsData] = await Promise.all([
        fetchStats(),
        fetchOrders(),
        fetchOutboxEvents('ALL'),
      ]);
      setStats(statsData);
      setOrders(ordersData);
      setEvents(eventsData);
      setError(null);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load data');
      return false;
    }
  }, []);

  // Retry removes the alert that holds it when the data loads; focus then goes to the main content, not the page.
  const retryLoad = async () => {
    if (await loadData()) {
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (!active || active === document.body || !active.isConnected) main.current?.focus();
      });
    }
  };

  useEffect(() => {
    if (inWorkspace) return undefined;
    void loadData();
    const timer = setInterval(() => void loadData(), REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [loadData, inWorkspace]);

  const handleManualPoll = async () => {
    setIsPolling(true);
    setPollError(null);
    try {
      setLastCycle(await triggerPoll());
      await loadData();
    } catch (err) {
      setPollError(`Relay cycle failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    } finally {
      setIsPolling(false);
    }
  };

  const retrying = events.filter((e) => e.status === 'PENDING' && e.retryCount > 0);
  const retryPolicy = stats?.retryPolicy ?? DEFAULT_RETRY_POLICY;

  return (
    <div className="app-container">
      {!inWorkspace && <DemoBanner onReset={() => void loadData()} />}
      {isDemoMode && <WorkspaceBar importOpen={importOpen} onImportOpenChange={setImportOpen} />}
      {inWorkspace ? (
        <WorkspaceHeader state={workspace} />
      ) : (
        <Header stats={stats} brokerMode={stats?.brokerMode ?? 'HEALTHY'} onRefresh={() => void loadData()} />
      )}

      {inWorkspace ? (
        <main className="app-main">
          <DeadLetterWorkbench onImport={() => setImportOpen(true)} />
          <RetryPlanner />
        </main>
      ) : (
        <main className="app-main" ref={main} tabIndex={-1}>
          {(error || pollError) && (
            <div className="alert" role="alert">
              <span>{error ?? pollError}</span>
              {error && (
                <button type="button" className="btn btn-secondary" onClick={() => void retryLoad()}>
                  Retry
                </button>
              )}
            </div>
          )}
  
          <Pipeline
            events={events}
            isPolling={isPolling}
            maxAttempts={retryPolicy.maxAttempts}
            onPollNow={handleManualPoll}
            onReplayed={() => void loadData()}
          />
  
          <div className="below">
            <div className="below-col">
              <OrdersPanel orders={orders} onOrderCreated={() => void loadData()} />
              <ConsumerFleet consumers={stats?.consumers ?? []} />
            </div>
            <FaultSimulator
              currentMode={stats?.brokerMode ?? 'HEALTHY'}
              currentFailureRate={stats?.brokerFailureRatePercent ?? 0}
              lastCycle={lastCycle}
              retrying={retrying}
              retryPolicy={retryPolicy}
              onConfigChanged={() => void loadData()}
            />
          </div>
  
          <DeadLetterInspector events={events} onReplayed={() => void loadData()} />
        </main>
      )}

      <footer className="app-footer">
        <span>Delivery is at-least-once: a lease that expires mid-delivery can send an event twice, and consumers ignore repeats.</span>
        <span>MIT licensed</span>
      </footer>
    </div>
  );
};

export default App;
