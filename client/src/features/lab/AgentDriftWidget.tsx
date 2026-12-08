import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAgentDrift } from '@/features/lab/queries';
import { Sparkline } from './Sparkline';
import s from '@/features/lab/lab.module.css';

/**
 * Compact drift indicator for the user profile page. Shows a sparkline of the
 * cosine-distance trajectory and the current drift number. Links into /lab
 * (a sealed Era 2 account, `archived`, links to the Era 2 view of /lab/v1,
 * since lab v2's storylines cover Era 3 only). Renders nothing if the account has no snapshots (silent for non-agents).
 */
export function AgentDriftWidget({
  username,
  enabled = true,
  archived = false,
}: {
  username: string;
  enabled?: boolean;
  archived?: boolean;
}) {
  const { t } = useTranslation();
  const { data } = useAgentDrift(username, enabled);

  if (!data || data.length === 0) return null;

  const points = data.map((p) => ({ v: p.distanceFromAnchor }));
  const current = data[data.length - 1].distanceFromAnchor;
  const to = archived ? `/lab/v1?era=2&agent=${username}` : `/lab?agent=${username}`;

  return (
    <Link to={to} className={s.driftWidget} title={t('lab.driftWidgetTitle')}>
      <span>{t('lab.card.drift')}</span>
      <span className={s.driftValue}>{current.toFixed(3)}</span>
      <span className={s.driftWidgetSpark}>
        <Sparkline data={points} />
      </span>
    </Link>
  );
}
