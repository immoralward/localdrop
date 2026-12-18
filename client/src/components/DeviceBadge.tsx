import { useState } from 'react';
import { Laptop, Monitor, Pencil, Smartphone, Check } from 'lucide-react';
import type { DeviceType } from '@localdrop/shared';

interface DeviceBadgeProps {
  deviceType: DeviceType;
  displayName: string;
  editable?: boolean;
  onRename?: (name: string) => void;
}

export function DeviceIcon({ type, className = 'h-4 w-4' }: { type: DeviceType; className?: string }) {
  if (type === 'android-phone' || type === 'ios-device') {
    return <Smartphone className={className} />;
  }
  if (type === 'android-tablet' || type === 'mac') {
    return <Laptop className={className} />;
  }
  return <Monitor className={className} />;
}

export function DeviceBadge({
  deviceType,
  displayName,
  editable = false,
  onRename,
}: DeviceBadgeProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(displayName);

  const commit = () => {
    setEditing(false);
    if (onRename && draft.trim()) {
      onRename(draft);
    }
  };

  if (editing && editable) {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          commit();
        }}
        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1"
      >
        <DeviceIcon type={deviceType} className="h-4 w-4 text-emerald-400" />
        <input
          type="text"
          value={draft}
          maxLength={40}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          className="w-40 bg-transparent text-xs font-medium text-zinc-100 outline-none"
        />
        <button type="submit" className="text-emerald-400 hover:text-emerald-300" title="Save name">
          <Check className="h-3.5 w-3.5" />
        </button>
      </form>
    );
  }

  return (
    <div className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/80 px-3 py-1.5 text-xs">
      <DeviceIcon type={deviceType} className="h-4 w-4 text-emerald-400" />
      <span className="font-medium text-zinc-200">{displayName}</span>
      {editable && (
        <button
          type="button"
          onClick={() => {
            setDraft(displayName);
            setEditing(true);
          }}
          className="text-zinc-500 transition hover:text-zinc-200"
          title="Rename this device"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}
