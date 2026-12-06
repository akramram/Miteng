import { useState, useEffect, useCallback } from 'react';
import { invoke as invokeTauri } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import Analytics from '@/lib/analytics';

const BUILTIN_DEFAULT_TEMPLATE = 'standard_meeting';
const DEFAULT_TEMPLATE_KEY = 'summaryTemplateDefault';

/** The template new summaries start with, chosen in Settings → Summaries. */
export function readDefaultTemplate(): string {
  try {
    return window.localStorage.getItem(DEFAULT_TEMPLATE_KEY) || BUILTIN_DEFAULT_TEMPLATE;
  } catch {
    return BUILTIN_DEFAULT_TEMPLATE;
  }
}

export function writeDefaultTemplate(id: string): void {
  try {
    if (id === BUILTIN_DEFAULT_TEMPLATE) window.localStorage.removeItem(DEFAULT_TEMPLATE_KEY);
    else window.localStorage.setItem(DEFAULT_TEMPLATE_KEY, id);
  } catch {
    // Without storage the built-in default stays in use.
  }
}

export function useTemplates() {
  const [availableTemplates, setAvailableTemplates] = useState<Array<{
    id: string;
    name: string;
    description: string;
  }>>([]);
  const [selectedTemplate, setSelectedTemplate] = useState<string>(readDefaultTemplate);

  const refreshTemplates = useCallback(async () => {
    try {
      const templates = await invokeTauri('api_list_templates') as Array<{
        id: string;
        name: string;
        description: string;
      }>;
      setAvailableTemplates(templates);
      // A default whose custom template was deleted falls back to the built-in one.
      setSelectedTemplate((current) => (templates.some((t) => t.id === current) ? current : BUILTIN_DEFAULT_TEMPLATE));
      return templates;
    } catch (error) {
      console.error('Failed to fetch templates:', error);
      return [];
    }
  }, []);

  // Fetch available templates on mount
  useEffect(() => {
    void refreshTemplates();
  }, [refreshTemplates]);

  // Create or overwrite a custom template. `templateJson` must match the template schema.
  const saveCustomTemplate = useCallback(async (templateId: string, templateJson: string) => {
    const savedId = await invokeTauri('api_save_custom_template', {
      templateId,
      templateJson,
    }) as string;
    await refreshTemplates();
    Analytics.trackFeatureUsed('template_saved');
    return savedId;
  }, [refreshTemplates]);

  // Delete a custom template (built-ins are not deletable).
  const deleteCustomTemplate = useCallback(async (templateId: string) => {
    await invokeTauri('api_delete_custom_template', { templateId });
    await refreshTemplates();
    Analytics.trackFeatureUsed('template_deleted');
    if (selectedTemplate === templateId) setSelectedTemplate(BUILTIN_DEFAULT_TEMPLATE);
    if (readDefaultTemplate() === templateId) writeDefaultTemplate(BUILTIN_DEFAULT_TEMPLATE);
  }, [refreshTemplates, selectedTemplate]);

  const isCustomTemplate = useCallback(async (templateId: string): Promise<boolean> => {
    try {
      return await invokeTauri('api_is_custom_template', { templateId }) as boolean;
    } catch {
      return false;
    }
  }, []);

  // Handle template selection
  const handleTemplateSelection = useCallback((templateId: string, templateName: string) => {
    setSelectedTemplate(templateId);
    toast.success('Template selected', {
      description: `Using "${templateName}" template for summary generation`,
    });
    Analytics.trackFeatureUsed('template_selected');
  }, []);

  return {
    availableTemplates,
    selectedTemplate,
    handleTemplateSelection,
    refreshTemplates,
    saveCustomTemplate,
    deleteCustomTemplate,
    isCustomTemplate,
  };
}
