'use client';
import { useEffect, useState } from 'react';
import { completion, onboardingSteps, type OnboardingInput } from '@/lib/onboarding';

type Status = { available: OnboardingInput['available']; connections: { provider: string; property: string | null }[]; progress?: OnboardingInput['progress'] };
const icon: Record<string, string> = { done: '✓', todo: '○', waiting: '…', optional: '◌' };

/** Getting started (mandate P4): the organisation's next steps, from what it has actually done and connected. */
export default function Onboarding({ organisationId, hasInvestigation, hasDiscovery, valuePerClick, goTo }: { organisationId: string | null; hasInvestigation: boolean; hasDiscovery: boolean; valuePerClick: number | null; goTo: (tab: string) => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem('vista-onboarding-hidden') === '1'; } catch { return false; } });
  useEffect(() => { fetch('/api/connections/status' + (organisationId ? '?organisationId=' + organisationId : ''), { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(setStatus).catch(() => setStatus(null)); }, [organisationId]);
  if (!status) return null;
  const steps = onboardingSteps({ signedIn: Boolean(organisationId), hasInvestigation, hasDiscovery, valuePerClick, available: status.available, connections: status.connections, progress: status.progress ?? null });
  const c = completion(steps);
  const toggle = (v: boolean) => { setHidden(v); try { localStorage.setItem('vista-onboarding-hidden', v ? '1' : '0'); } catch { /* optional */ } };
  if (hidden) return <div className="pulse-schedule onboarding-collapsed"><span>Getting started: {c.done} of {c.total} done</span><button className="link-button" onClick={() => toggle(false)}>Show steps</button></div>;
  return <section className="studio-section onboarding" aria-label="Getting started"><div className="discovery-head"><h3>Getting started · {c.done} of {c.total} done</h3><p className="section-note">Your path from investigation to measured outcomes, based on what this organisation has actually connected and done.{organisationId ? '' : ' Sign in to an organisation to connect its accounts.'}</p></div>
    <ol className="onboarding-steps">{steps.map(s => <li key={s.id} className={'onboarding-' + s.state}><span aria-hidden="true">{icon[s.state]}</span><div><strong>{s.label}</strong><small>{s.detail}</small></div>{s.state !== 'done' && s.state !== 'waiting' && <button className="link-button" onClick={() => goTo(s.tab)}>Open</button>}<span className="sr-only">{s.state === 'done' ? 'Done' : s.state === 'waiting' ? 'Waiting on the owner' : s.state === 'optional' ? 'Optional' : 'To do'}</span></li>)}</ol>
    <button className="link-button" onClick={() => toggle(true)}>Hide these steps</button>
  </section>;
}
