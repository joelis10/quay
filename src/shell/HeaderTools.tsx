import { Icon } from "../ui/Icon";
import { capBadge } from "../ui/format";

type BellButtonProps = {
  count: number;
  onClick?: () => void;
};

export function BellButton({ count, onClick }: BellButtonProps) {
  return (
    <button type="button" className="btn ghost icon bell sm" data-bell title="Notifications" onClick={onClick}>
      <Icon name="bell" />
      {count > 0 ? <span className="dot">{capBadge(count)}</span> : null}
    </button>
  );
}

type DndButtonProps = {
  on: boolean;
  onToggle: () => void;
};

export function DndButton({ on, onToggle }: DndButtonProps) {
  return (
    <button
      type="button"
      className={"btn ghost sm" + (on ? "" : " icon")}
      data-dnd
      aria-pressed={on}
      title="Do not disturb"
      onClick={onToggle}
    >
      <Icon name="moon" />
      {on ? <span>Do not disturb</span> : null}
    </button>
  );
}
