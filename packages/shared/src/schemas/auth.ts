import { z } from 'zod';
import {
  BytesSchema,
  DescriptionSchema,
  IdSchema,
  IsoDateTimeSchema,
  LabelSchema,
} from './common.js';

/**
 * Authentication / authorisation / user-management contracts.
 *
 * These schemas are shared by the HTTP API (Fastify/Express), the web client and
 * the desktop client so that payload validation never diverges between tiers.
 */

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const UserRoleSchema = z.enum(['admin', 'user']);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserStatusSchema = z.enum(['pending', 'approved', 'rejected']);
export type UserStatus = z.infer<typeof UserStatusSchema>;

/* -------------------------------------------------------------------------- */
/* Field primitives                                                            */
/* -------------------------------------------------------------------------- */

/** Usernames are limited to a conservative, shell safe character set. */
export const UsernameSchema = z
  .string()
  .trim()
  .min(3, 'username must be at least 3 characters')
  .max(32, 'username must be at most 32 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
    'username may only contain letters, digits, underscore, dot and dash',
  );
export type Username = z.infer<typeof UsernameSchema>;

export const PasswordSchema = z
  .string()
  .min(8, 'password must be at least 8 characters')
  .max(128, 'password must be at most 128 characters');
export type Password = z.infer<typeof PasswordSchema>;

export const EmailSchema = z.string().trim().email().max(254);
export type Email = z.infer<typeof EmailSchema>;

/* -------------------------------------------------------------------------- */
/* Login / register                                                            */
/* -------------------------------------------------------------------------- */

export const LoginRequestSchema = z
  .object({
    // Login is intentionally lenient: never leak the registration rules and
    // never reject legacy accounts that predate the current policy.
    username: z.string().trim().min(1, 'username is required').max(64),
    password: z.string().min(1, 'password is required').max(128),
  })
  .strict();
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const RegisterRequestSchema = z
  .object({
    username: UsernameSchema,
    password: PasswordSchema,
    email: EmailSchema.optional(),
    /**
     * Optional invite code. When `registrationRequiresApproval` is enabled the
     * created account lands in `pending` until an admin approves it.
     */
    inviteCode: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

/* -------------------------------------------------------------------------- */
/* Auth user / tokens                                                          */
/* -------------------------------------------------------------------------- */

export const AuthUserSchema = z
  .object({
    id: IdSchema,
    username: z.string().min(1).max(64),
    role: UserRoleSchema,
    status: UserStatusSchema,
    email: EmailSchema.nullable().optional(),
    groupId: IdSchema.nullable().optional(),
    groupName: z.string().min(1).max(64).nullable().optional(),
    storageQuotaBytes: BytesSchema,
    storageUsedBytes: BytesSchema,
    isActive: z.boolean(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    lastLoginAt: IsoDateTimeSchema.nullable().optional(),
  })
  .strict();
export type AuthUser = z.infer<typeof AuthUserSchema>;

export const AuthTokensResponseSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    tokenType: z.literal('Bearer').default('Bearer'),
    /** Access-token lifetime in seconds. */
    expiresIn: z.number().int().positive().max(60 * 60 * 24 * 365),
    user: AuthUserSchema,
  })
  .strict();
export type AuthTokensResponse = z.infer<typeof AuthTokensResponseSchema>;

/* -------------------------------------------------------------------------- */
/* User groups                                                                 */
/* -------------------------------------------------------------------------- */

export const UserGroupSchema = z
  .object({
    id: IdSchema,
    name: LabelSchema,
    description: DescriptionSchema.nullable().optional(),
    storageQuotaBytes: BytesSchema,
    maxConcurrentTasks: z.number().int().min(1).max(64),
    defaultSpeedLimitKbps: z.number().int().nonnegative().nullable().optional(),
    canUseIptv: z.boolean(),
    canUseProxy: z.boolean(),
    isDefault: z.boolean(),
    memberCount: z.number().int().nonnegative().optional(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();
export type UserGroup = z.infer<typeof UserGroupSchema>;

export const CreateGroupSchema = z
  .object({
    name: LabelSchema,
    description: DescriptionSchema.nullable().optional(),
    storageQuotaBytes: BytesSchema.default(0),
    maxConcurrentTasks: z.number().int().min(1).max(64).default(2),
    defaultSpeedLimitKbps: z.number().int().nonnegative().nullable().optional(),
    canUseIptv: z.boolean().default(false),
    canUseProxy: z.boolean().default(false),
    isDefault: z.boolean().default(false),
  })
  .strict();
export type CreateGroup = z.infer<typeof CreateGroupSchema>;

/** PATCH-style payload: every field is optional, unknown fields are rejected. */
export const UpdateGroupSchema = CreateGroupSchema.partial().strict();
export type UpdateGroup = z.infer<typeof UpdateGroupSchema>;

/* -------------------------------------------------------------------------- */
/* Admin user management                                                       */
/* -------------------------------------------------------------------------- */

export const AdminCreateUserSchema = z
  .object({
    username: UsernameSchema,
    password: PasswordSchema,
    role: UserRoleSchema.default('user'),
    status: UserStatusSchema.default('approved'),
    email: EmailSchema.optional(),
    groupId: IdSchema.nullable().optional(),
    storageQuotaBytes: BytesSchema.optional(),
  })
  .strict();
export type AdminCreateUser = z.infer<typeof AdminCreateUserSchema>;

export const AdminUpdateUserSchema = z
  .object({
    password: PasswordSchema.optional(),
    role: UserRoleSchema.optional(),
    status: UserStatusSchema.optional(),
    email: EmailSchema.nullable().optional(),
    groupId: IdSchema.nullable().optional(),
    storageQuotaBytes: BytesSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .strict();
export type AdminUpdateUser = z.infer<typeof AdminUpdateUserSchema>;

/* -------------------------------------------------------------------------- */
/* Storage quota view                                                          */
/* -------------------------------------------------------------------------- */

export const StorageQuotaSchema = z
  .object({
    userId: IdSchema,
    usedBytes: BytesSchema,
    /** `null` means "unlimited" (admin accounts / unlimited groups). */
    quotaBytes: BytesSchema.nullable(),
    /** `null` when {@link quotaBytes} is `null`. */
    availableBytes: BytesSchema.nullable(),
    /** Used / quota ratio, `null` when the quota is unlimited. May exceed 1. */
    usedRatio: z.number().nonnegative().nullable(),
    unlimited: z.boolean(),
    maxConcurrentTasks: z.number().int().min(1).max(64),
    activeTaskCount: z.number().int().nonnegative(),
  })
  .strict();
export type StorageQuota = z.infer<typeof StorageQuotaSchema>;
