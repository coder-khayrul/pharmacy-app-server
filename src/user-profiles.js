export const userProfileFilter = (uid) => ({
  $or: [{ _id: uid }, { uid }],
});

const profileFieldsByRole = {
  customer: new Set(["name", "phoneNumber", "gender", "dateOfBirth", "address"]),
  staff: new Set(["name", "phoneNumber", "gender", "dateOfBirth"]),
  admin: new Set(["name", "phoneNumber"]),
};
const allowedGenders = new Set(["", "female", "male", "other", "prefer-not-to-say"]);
const allowedCustomerGenders = new Set(["", "female", "male"]);

export const validateUserProfileUpdate = (body, role) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Enter valid profile details." };
  }
  const allowedFields = profileFieldsByRole[role];
  if (!allowedFields) return { error: "This account role cannot edit profile details." };
  if (Object.keys(body).some((field) => !allowedFields.has(field))) {
    return { error: "Some profile fields are controlled by an administrator and cannot be changed here." };
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) {
    return { error: "Enter a name between 1 and 100 characters." };
  }

  const phoneNumber = typeof body.phoneNumber === "string" ? body.phoneNumber.trim() : "";
  if (
    phoneNumber.length > 30 ||
    (phoneNumber &&
      (!/^\+?[\d\s()-]+$/.test(phoneNumber) ||
        phoneNumber.replace(/\D/g, "").length < 7 ||
        phoneNumber.replace(/\D/g, "").length > 15))
  ) {
    return { error: "Enter a valid phone number with 7 to 15 digits." };
  }

  const values = { name, phoneNumber };
  if (role !== "admin") {
    const gender = typeof body.gender === "string" ? body.gender : "";
    const roleGenders = role === "customer" ? allowedCustomerGenders : allowedGenders;
    if (!roleGenders.has(gender)) {
      return { error: "Choose a valid gender option." };
    }

    const dateOfBirth = typeof body.dateOfBirth === "string" ? body.dateOfBirth : "";
    if (dateOfBirth) {
      const date = new Date(`${dateOfBirth}T00:00:00.000Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) ||
        Number.isNaN(date.getTime()) ||
        date.toISOString().slice(0, 10) !== dateOfBirth ||
        dateOfBirth > new Date().toISOString().slice(0, 10)
      ) {
        return { error: "Enter a valid date of birth that is not in the future." };
      }
    }
    values.gender = gender;
    values.dateOfBirth = dateOfBirth;
  }

  if (role === "customer") {
    const address = typeof body.address === "string" ? body.address.trim() : "";
    if (address.length > 300) return { error: "Delivery address must be 300 characters or fewer." };
    values.address = address;
  }

  return { values };
};

export const isValidProfileAvatar = (base64) => {
  if (
    typeof base64 !== "string" ||
    base64.length === 0 ||
    base64.length > 1_400_000 ||
    base64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
  ) {
    return false;
  }
  const image = Buffer.from(base64, "base64");
  return (
    image.length <= 1_000_000 &&
    image.length >= 4 &&
    image[0] === 0xff &&
    image[1] === 0xd8 &&
    image[2] === 0xff &&
    image[image.length - 2] === 0xff &&
    image[image.length - 1] === 0xd9
  );
};

export const syncUserProfile = async (
  userProfiles,
  { uid, email, name, role, allowEmailMatch = false },
) => {
  const now = new Date();
  const normalizedEmail = (email || "").trim().toLowerCase();
  const identities = [{ _id: uid }, { uid }];
  if (allowEmailMatch && normalizedEmail) identities.push({ email: normalizedEmail });

  await userProfiles.updateOne(
    { $or: identities },
    {
      $set: {
        uid,
        email: normalizedEmail,
        role,
        updatedAt: now,
      },
      $setOnInsert: {
        _id: uid,
        name: typeof name === "string" ? name.trim().slice(0, 100) : "",
        createdAt: now,
        cart: {},
        wishlist: [],
      },
    },
    { upsert: true },
  );
};
