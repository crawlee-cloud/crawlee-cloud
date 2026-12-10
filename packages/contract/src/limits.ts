/**
 * Length limits shared by request validation and the servers that enforce
 * them. A username is a slug of at most 30 characters (Apify identifies
 * actors as `username/name`).
 */
export const USERNAME_MAX_LENGTH = 30;
