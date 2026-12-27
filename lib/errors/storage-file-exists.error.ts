import { StorageError } from './storage.error.js';

/** `put()` with `ifNotExists` found a file at the key, and left it as it was. Status 409. */
export class StorageFileExistsError extends StorageError {
  readonly status = 409;
  constructor(
    readonly key: string,
    options?: ErrorOptions,
  ) {
    super(`"${key}" already exists`, options);
  }
}
