import { useRef, useState } from "react";
import {
  COLLABORATION_MODES,
  MODE_LABELS,
  MODE_DESCRIPTIONS,
  collaborationWorkers,
  isCollaborationMode,
  modeUnavailable,
  type RoomConfig,
} from "@agent-office/shared";
import {
  Check,
  ChevronDown,
  ChevronRight,
  SlidersHorizontal,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useCollaborationOptions, useUiPrefs } from "../store/uiPrefs";
import { ModeIcon } from "./CollaborationMode";
import { CollaborationSettings } from "./CollaborationSettings";

export function CollaborationMenu({
  room,
  preview = false,
}: {
  room: RoomConfig;
  preview?: boolean;
}) {
  const { mode } = useCollaborationOptions(room);
  const setCollaboration = useUiPrefs((s) => s.setCollaboration);
  const saved = useUiPrefs((s) => s.collaboration[room.id]?.settings);
  const [editing, setEditing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const count = collaborationWorkers(room).length;
  const [offset, setOffset] = useState({ sideOffset: 9, alignOffset: 0 });
  function placeMenu(open: boolean) {
    if (!open || !trigger.current) return;
    const rect = trigger.current.getBoundingClientRect();
    const form = trigger.current.closest("form");
    // Leave the draft visible on a tall desktop. On a short screen prefer room for the choices.
    setOffset(
      form
        ? {
            sideOffset: Math.max(
              9,
              Math.min(
                rect.top - form.getBoundingClientRect().top + 24,
                rect.top - 640,
              ),
            ),
            alignOffset: window.innerWidth > 760 ? -60 : 0,
          }
        : { sideOffset: 9, alignOffset: 0 },
    );
  }
  return (
    <>
      <DropdownMenu.Root modal={false} onOpenChange={placeMenu}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="collab-trigger"
            ref={trigger}
            aria-label={`协作方式：${MODE_LABELS[mode]}`}
            title={MODE_LABELS[mode] + " · 切换协作方式"}
          >
            <ModeIcon mode={mode} size={17} />
            <span>{MODE_LABELS[mode]}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="collab-menu"
            aria-label="协作方式"
            side="top"
            align="start"
            {...offset}
            collisionPadding={10}
            loop
            onCloseAutoFocus={(event) => {
              if (editing) event.preventDefault();
            }}
          >
            <DropdownMenu.Label className="collab-menu-heading">
              协作模式{preview && " · 只读预览"}
            </DropdownMenu.Label>
            <DropdownMenu.RadioGroup
              value={mode}
              onValueChange={(value) => {
                if (
                  !preview &&
                  isCollaborationMode(value) &&
                  !modeUnavailable(value, count)
                ) {
                  setCollaboration(
                    room.id,
                    saved?.[value] ??
                      (value === "arena"
                        ? { mode: value, checkpoint: true }
                        : { mode: value }),
                  );
                }
              }}
            >
              {COLLABORATION_MODES.map((id) => {
                const unavailable = modeUnavailable(id, count);
                return (
                  <DropdownMenu.RadioItem
                    key={id}
                    value={id}
                    className="collab-option"
                    disabled={preview || !!unavailable}
                  >
                    <ModeIcon mode={id} size={21} />
                    <span>
                      <strong>{MODE_LABELS[id]}</strong>
                      <small>{unavailable ?? MODE_DESCRIPTIONS[id]}</small>
                    </span>
                    <DropdownMenu.ItemIndicator>
                      <Check size={19} strokeWidth={2.25} aria-hidden="true" />
                    </DropdownMenu.ItemIndicator>
                  </DropdownMenu.RadioItem>
                );
              })}
            </DropdownMenu.RadioGroup>
            {!preview && (
              <>
                <DropdownMenu.Separator className="collab-rule" />
                <DropdownMenu.Item
                  className="collab-preferences"
                  onSelect={() => setEditing(true)}
                >
                  <SlidersHorizontal size={19} aria-hidden="true" />
                  协作设置
                  <ChevronRight size={17} aria-hidden="true" />
                </DropdownMenu.Item>
              </>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {editing && !preview && (
        <CollaborationSettings
          key={room.id}
          room={room}
          onDismiss={() => {
            setEditing(false);
            trigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}
