/**
 * Length limits shared by request validation and the servers that enforce
 * them. A username is a slug of at most 30 characters (Apify identifies
 * actors as `username/name`).
 */
export const USERNAME_MAX_LENGTH = 30;

/**
 * Longest actor reference a request may carry where any form resolveActor
 * accepts is allowed (id, name, `username~name`, `username/name`): username +
 * separator + actor name (CreateActorSchema caps names at 100).
 */
export const ACTOR_REF_MAX_LENGTH = USERNAME_MAX_LENGTH + 1 + 100;
