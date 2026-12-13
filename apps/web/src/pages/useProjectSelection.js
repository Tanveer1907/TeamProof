import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext.jsx';

// This account-scoped preference lives only in the current tab's query client.
// A saved selection never substitutes for authorization or current membership.
export function useProjectSelection() {
  const { user } = useAuth();
  const client = useQueryClient();
  const key = ['project-choice', user._id];
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => client.getQueryData(key) ?? '',
    initialData: '',
    enabled: false,
    gcTime: Infinity,
  });
  return [data, id => client.setQueryData(key, id)];
}

export function usePinnedProject(projects) {
  const [choice, setChoice] = useProjectSelection();
  const current = choice ? projects?.find(p => p._id === choice) : projects?.[0];
  useEffect(() => {
    if (!choice && current) setChoice(current._id);
  }, [choice, current, setChoice]);
  return [current, setChoice];
}
