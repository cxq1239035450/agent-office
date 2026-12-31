import { useState } from 'react';
import type { AgentWorkbenchTab } from '../components/AgentConfigModal';
import type { CapabilityPage } from '../components/AbilityCenter';

export interface MemberModalState {
  agentId: string | null;
  seatNumber?: number;
  tab?: AgentWorkbenchTab;
}

/** Which dialogs of the shell are open. Kept together so one component can render them all. */
export function useOfficeModals() {
  const [inbox, setInbox] = useState<{
    focusId?: string;
    settings?: boolean;
  } | null>(null);
  const [showLan, setShowLan] = useState(false);
  const [member, setMember] = useState<MemberModalState | null>(null);
  // Closing the library returns to the member dialog it was opened from.
  const [returnAgentId, setReturnAgentId] = useState<string | null>(null);
  const [capabilityPage, setCapabilityPage] = useState<CapabilityPage | null>(
    null,
  );
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  return {
    inbox,
    setInbox,
    showLan,
    setShowLan,
    member,
    setMember,
    returnAgentId,
    setReturnAgentId,
    capabilityPage,
    setCapabilityPage,
    detailTaskId,
    setDetailTaskId,
  };
}

export type OfficeModalsState = ReturnType<typeof useOfficeModals>;
