'use client';

import { useState } from 'react';
import { LayoutTemplate } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useTemplates, writeDefaultTemplate } from '@/hooks/meeting-details/useTemplates';

/** Settings card: the template new summaries start with. */
export function SummaryTemplateSettings() {
  const { availableTemplates, selectedTemplate } = useTemplates();
  const [defaultTemplate, setDefaultTemplate] = useState<string | null>(null);
  // useTemplates already starts from the saved default and drops one that no longer exists.
  const value = defaultTemplate ?? selectedTemplate;
  const description = availableTemplates.find((template) => template.id === value)?.description;

  const choose = (id: string) => {
    writeDefaultTemplate(id);
    setDefaultTemplate(id);
  };

  return (
    <div className="rounded-2xl border border-af-border bg-af-panel-2/40 p-5">
      <div className="mb-2 flex items-center gap-2">
        <LayoutTemplate size={18} className="text-af-text-3" />
        <h3 className="text-[15px] font-semibold text-af-text">Default summary template</h3>
      </div>
      <p className="mb-4 text-sm text-af-text-2">
        Used for automatic summaries and preselected on every meeting. You can still switch a single meeting under Summary options.
      </p>
      <Select value={availableTemplates.length > 0 ? value : undefined} onValueChange={choose}>
        <SelectTrigger className="h-9 max-w-sm text-sm">
          <SelectValue placeholder="Loading templates…" />
        </SelectTrigger>
        <SelectContent>
          {availableTemplates.map((template) => (
            <SelectItem key={template.id} value={template.id}>
              {template.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {description && <p className="mt-2 text-xs text-af-text-4">{description}</p>}
    </div>
  );
}
