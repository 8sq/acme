const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,31}$/u;
const emailPattern = /^[^@\s\p{Cc}\p{Cf}]+@[^@\s\p{Cc}\p{Cf}]+$/u;
const maxEmailLength = 254;
const minPasswordLength = 8;
const maxPasswordLength = 256;

// Lowercase: the database stores and compares it that way.
export const normalizeUsername = (value: string) => {
  const username = value.trim().toLowerCase();
  return usernamePattern.test(username) ? username : null;
};

export const normalizeEmail = (value: string) => {
  const email = value.trim().toLowerCase();
  const isValid = email.length <= maxEmailLength && emailPattern.test(email);
  return isValid ? email : null;
};

// With an `@`, an email; else a username. Null when neither can exist.
export const normalizeIdentifier = (value: string) => {
  return value.includes("@") ? normalizeEmail(value) : normalizeUsername(value);
};

// The message to show, or null when the password is fine.
export const checkNewPassword = (
  password: string,
  confirmation: string,
  forbiddenValues: string[],
) => {
  const normalized = password.normalize("NFC");
  // oxlint-disable-next-line no-misused-spread -- the limits count code points
  const length = [...normalized].length;
  if (length < minPasswordLength || length > maxPasswordLength) {
    return `A password is ${minPasswordLength} to ${maxPasswordLength} characters.`;
  }
  if (password !== confirmation) return "The two passwords differ.";

  const lowercase = normalized.toLowerCase();
  const isForbidden = forbiddenValues.some((value) => {
    return value.trim().normalize("NFC").toLowerCase() === lowercase;
  });
  return isForbidden ? "The password cannot be your username or email." : null;
};
