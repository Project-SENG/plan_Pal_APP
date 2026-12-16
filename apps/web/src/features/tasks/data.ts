import { useQuery } from '@tanstack/react-query';
import { useIdentity } from '../identity/IdentityContext';
import type { MatrixTaskDetail } from '../matrix/model';
import type { List, Profile } from './model';

function useResource<T>(path: string) {
  const { account, session } = useIdentity();
  return useQuery({ queryKey: ['tasks', session?.user.id, path], enabled: !!session, retry: false,
    staleTime: path === 'lists' ? 30000 : 0,
    queryFn: ({ signal }) => account.request('/api/v1/' + path, { signal }) as Promise<T> });
}
export const useLists = () => useResource<{ items: List[] }>('lists');
export const useProfile = () => useResource<Profile>('me');
export function useDetail(id?: string) {
  const { account, session } = useIdentity();
  const path = 'tasks/' + encodeURIComponent(id ?? '');
  return useQuery({
    queryKey: ['tasks', session?.user.id, path], enabled: !!session && !!id, retry: false,
    queryFn: ({ signal }) => account.request('/api/v1/' + path, { signal }) as Promise<MatrixTaskDetail>,
    refetchInterval: query => query.state.data?.classification.state === 'pending' ? 5000 : false,
  });
}
export const json = (method: string, body: unknown) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
