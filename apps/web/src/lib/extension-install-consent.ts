import { ApiError } from '@projekt-manga/api-client';
import { UNSIGNED_REPOSITORY_ERROR } from '@projekt-manga/schemas';

export async function withUnsignedConsent<T>(
  attempt: (acknowledge?: boolean) => Promise<T>,
  confirm?: () => boolean | Promise<boolean>,
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (
      !(error instanceof ApiError) ||
      error.status !== 409 ||
      !error.message.startsWith(UNSIGNED_REPOSITORY_ERROR) ||
      !confirm ||
      !(await confirm())
    ) {
      throw error;
    }
    return attempt(true);
  }
}
