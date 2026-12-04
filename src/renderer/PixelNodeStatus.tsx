import type { NodeStatus } from '../shared/types';
import { PixelIcon, type PixelIconName } from './PixelIcon';

const statusIcons: Record<Exclude<NodeStatus, 'starting' | 'running' | 'resuming'>, PixelIconName> = {
  idle: 'idle',
  pausing: 'pause',
  paused: 'pause',
  queued: 'clock',
  blocked: 'alert',
  completed: 'check',
};

export function PixelNodeStatus({ value, motion }: { value: NodeStatus; motion?: 'running' | 'completed' | 'live' }) {
  const bars = value === 'starting' || value === 'running' || value === 'resuming';
  return <span className="pixel-node-status" data-status={value} data-motion={motion} aria-hidden="true">
    {bars ? <RunningLights /> : <PixelIcon name={statusIcons[value]} />}
  </span>;
}

function RunningLights() {
  const lights = [4, 6, 8].map((height, index) => <rect key={height} x={2 + index * 3} y={10 - height} width="2" height={height} />);
  return <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" shapeRendering="crispEdges"
    focusable="false" aria-hidden="true" data-pixel-icon="running">
    <g className="pixel-node-status-unlit">{lights}</g>
    <g className="pixel-node-status-lights">{lights}</g>
  </svg>;
}
