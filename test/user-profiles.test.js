import assert from "node:assert/strict";
import test from "node:test";

import {
  isValidProfileAvatar,
  syncUserProfile,
  userProfileFilter,
  validateUserProfileUpdate,
} from "../src/user-profiles.js";

const matches = (document, query) => query.$or.some((condition) =>
  Object.entries(condition).every(([key, value]) => document[key] === value),
);

const createUserProfiles = (documents = []) => ({
  documents,
  async updateOne(query, update, options) {
    let profile = this.documents.find((document) => matches(document, query));
    if (!profile && options.upsert) {
      profile = { ...update.$setOnInsert, ...update.$set };
      this.documents.push(profile);
      return;
    }
    if (profile) Object.assign(profile, update.$set);
  },
});

test("sync adopts a profile with the same email and preserves customer data", async () => {
  const profiles = createUserProfiles([{
    _id: "previous-firebase-uid",
    uid: "previous-firebase-uid",
    email: "khayrulislam200822@gmail.com",
    name: "Previous profile name",
    cart: { medicine: 2 },
    wishlist: ["medicine"],
    createdAt: new Date(0),
  }]);

  await syncUserProfile(profiles, {
    uid: "current-firebase-uid",
    email: " Khayrulislam200822@gmail.com ",
    name: "Khayrul Islam",
    role: "admin",
    allowEmailMatch: true,
  });

  assert.equal(profiles.documents.length, 1);
  assert.equal(profiles.documents[0]._id, "previous-firebase-uid");
  assert.equal(profiles.documents[0].uid, "current-firebase-uid");
  assert.equal(profiles.documents[0].email, "khayrulislam200822@gmail.com");
  assert.equal(profiles.documents[0].role, "admin");
  assert.equal(profiles.documents[0].name, "Previous profile name");
  assert.deepEqual(profiles.documents[0].cart, { medicine: 2 });
  assert.deepEqual(profiles.documents[0].wishlist, ["medicine"]);
  assert.equal(matches(profiles.documents[0], userProfileFilter("current-firebase-uid")), true);
});

test("sync creates a profile keyed by Firebase UID when no email profile exists", async () => {
  const profiles = createUserProfiles();

  await syncUserProfile(profiles, {
    uid: "new-firebase-uid",
    email: "new@example.com",
    name: "New User",
    role: "customer",
  });

  assert.equal(profiles.documents.length, 1);
  assert.equal(profiles.documents[0]._id, "new-firebase-uid");
  assert.equal(profiles.documents[0].name, "New User");
  assert.deepEqual(profiles.documents[0].cart, {});
  assert.deepEqual(profiles.documents[0].wishlist, []);
});

test("profile updates allow only fields editable by the account role", () => {
  assert.deepEqual(validateUserProfileUpdate({
    name: "  Customer Name ",
    phoneNumber: "+880 1712-345678",
    gender: "female",
    dateOfBirth: "2001-02-03",
    address: "  Pharmacy Road  ",
  }, "customer"), {
    values: {
      name: "Customer Name",
      phoneNumber: "+880 1712-345678",
      gender: "female",
      dateOfBirth: "2001-02-03",
      address: "Pharmacy Road",
    },
  });
  assert.deepEqual(validateUserProfileUpdate({
    name: "Staff Name",
    phoneNumber: "",
    role: "admin",
  }, "staff"), {
    error: "Some profile fields are controlled by an administrator and cannot be changed here.",
  });
  assert.deepEqual(validateUserProfileUpdate({
    name: "Admin Name",
    phoneNumber: "1234567",
    gender: "male",
  }, "admin"), {
    error: "Some profile fields are controlled by an administrator and cannot be changed here.",
  });
  assert.equal(validateUserProfileUpdate({
    name: "Customer Name",
    phoneNumber: "",
    gender: "",
    dateOfBirth: "2026-02-30",
    address: "",
  }, "customer").error, "Enter a valid date of birth that is not in the future.");
  assert.equal(validateUserProfileUpdate({
    name: "Customer Name",
    phoneNumber: "",
    gender: "other",
    dateOfBirth: "",
    address: "",
  }, "customer").error, "Choose a valid gender option.");
  assert.equal(validateUserProfileUpdate({
    name: "Staff Name",
    phoneNumber: "",
    gender: "other",
    dateOfBirth: "",
  }, "staff").values.gender, "other");
});

test("profile avatar validation accepts bounded JPEG data only", () => {
  assert.equal(isValidProfileAvatar("/9j/2Q=="), true);
  assert.equal(isValidProfileAvatar("PHN2Zy8+"), false);
  assert.equal(isValidProfileAvatar(""), false);
});
