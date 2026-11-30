'use client';

import ReportModal from '@/components/moderation/ReportModal';
import type { Karaoke } from '@/lib/types';

export default function ProjectReportDialog({
  project,
  onClose,
  onSent,
}: {
  project: Karaoke;
  reporterId?: string;
  onClose: () => void;
  onSent: () => void;
}) {
  return (
    <ReportModal
      targetType="karaoke"
      targetId={project.id}
      targetLabel={project.title}
      onClose={onClose}
      onSent={onSent}
    />
  );
}
