// server.js
require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");

const app = express();
app.use(express.json());
app.use(cors());

const PORT = process.env.PORT || 4000;
const MONGODB_URI =
  process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/hospitalDB";

if (!MONGODB_URI) {
  console.error("Please set MONGODB_URI in your .env");
  process.exit(1);
}

// --- Mongoose connection ---
mongoose
  .connect(MONGODB_URI, {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  })
  .then(() => console.log("✅ Connected to MongoDB (Compass/local)"))
  .catch((err) => {
    console.error("❌ MongoDB connection error:", err);
    process.exit(1);
  });

// --- Schemas ---
const patientSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  age: { type: Number, required: true },
  gender: { type: String, enum: ["Male", "Female", "Other"], required: true },
  department: { type: String, required: true },
  visitType: { type: String, required: true },
  tokenNumber: { type: String, required: true, unique: true },
  isEmergency: { type: Boolean, default: false },
  isSeniorCitizen: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
  status: {
    type: String,
    enum: ["Waiting", "In Progress", "Completed"],
    default: "Waiting",
  },
});

const Patient = mongoose.model("Patient", patientSchema);

// counter for tokens
const counterSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  seq: { type: Number, default: 0 },
});
const Counter = mongoose.model("Counter", counterSchema);

async function getNextSequence(key = "patientToken") {
  const updated = await Counter.findOneAndUpdate(
    { key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return updated.seq;
}

// --- Routes ---
app.post("/api/patients", async (req, res) => {
  try {
    const { name, age, gender, department, visitType } = req.body;

    if (!name || !age || !gender || !department || !visitType) {
      return res.status(400).json({ message: "All fields are required." });
    }
    if (typeof age !== "number" || age <= 0 || age > 120) {
      return res.status(400).json({ message: "Invalid age." });
    }
    if (!["Male", "Female", "Other"].includes(gender)) {
      return res.status(400).json({ message: "Invalid gender." });
    }

    const isSeniorCitizen = age >= 60;
    const isEmergency =
      String(visitType).toLowerCase() === "emergency" ||
      String(department).toLowerCase() === "emergency";

    const seq = await getNextSequence();
    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const tokenNumber = `${datePart}-${seq.toString().padStart(4, "0")}`;

    const patient = new Patient({
      name,
      age,
      gender,
      department,
      visitType,
      tokenNumber,
      isEmergency,
      isSeniorCitizen,
    });

    await patient.save();
    return res.status(201).json(patient);
  } catch (err) {
    console.error("Error creating patient:", err);
    return res.status(500).json({ message: "Internal server error." });
  }
});

// --- Find patient by token & department ---
app.get("/api/patients/:token/:department", async (req, res) => {
  try {
    const { token, department } = req.params;

    if (!token || !department) {
      return res
        .status(400)
        .json({ message: "Token and department are required" });
    }

    const patient = await Patient.findOne({
      tokenNumber: token,
      department,
    });

    if (!patient) {
      return res.status(404).json({ message: "Patient not found" });
    }

    // simulate status for demo (you can replace this with actual field in schema)
    const statusOptions = ["Waiting", "In Progress", "Completed"];
    const randomStatus =
      statusOptions[Math.floor(Math.random() * statusOptions.length)];

    return res.json({
      ...patient.toObject(),
      status: randomStatus,
      registrationTime: patient.createdAt,
    });
  } catch (err) {
    console.error("Error fetching patient:", err);
    return res.status(500).json({ message: "Internal server error" });
  }
});

// --- Queue Stats ---
app.get("/api/stats", async (req, res) => {
  try {
    const totalPatients = await Patient.countDocuments();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const totalServedToday = await Patient.countDocuments({
      createdAt: { $gte: todayStart },
      status: "Completed", // if you track status
    });

    // Average wait time (dummy for now, e.g. 15min per patient waiting)
    const waitingPatients = await Patient.countDocuments({ status: "Waiting" });
    const averageWaitTime = waitingPatients > 0 ? 15 : 0;

    // busiest department
    const deptAgg = await Patient.aggregate([
      { $group: { _id: "$department", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 },
    ]);

    const busiestDepartment = deptAgg[0]?._id || "None";

    res.json({
      totalPatients,
      totalServedToday,
      averageWaitTime,
      busiestDepartment,
    });
  } catch (err) {
    console.error("Error fetching stats:", err);
    res.status(500).json({ message: "Error fetching stats" });
  }
});

// --- Department Queue Info ---
app.get("/api/departments", async (req, res) => {
  try {
    // group by department
    const departments = await Patient.aggregate([
      {
        $group: {
          _id: "$department",
          waiting: {
            $push: {
              tokenNumber: "$tokenNumber",
              name: "$name",
              isEmergency: "$isEmergency",
              isSeniorCitizen: "$isSeniorCitizen",
              createdAt: "$createdAt",
              status: "$status",
            },
          },
        },
      },
    ]);

    // format departments with current/next token
    const formatted = departments.map((d) => {
      const waitingList = d.waiting.filter((p) => p.status === "Waiting");
      const servingList = d.waiting.filter((p) => p.status === "In Progress");
      const servedList = d.waiting.filter((p) => p.status === "Completed");

      // Sort waiting patients by priority: Emergency > Senior Citizen > Normal, then by registration time
      const sortedWaitingList = waitingList.sort((a, b) => {
        // Priority: Emergency = 3, Senior = 2, Normal = 1
        const getPriority = (patient) => {
          if (patient.isEmergency) return 3;
          if (patient.isSeniorCitizen) return 2;
          return 1;
        };
        
        const priorityA = getPriority(a);
        const priorityB = getPriority(b);
        
        // Sort by priority first (higher priority first)
        if (priorityA !== priorityB) {
          return priorityB - priorityA;
        }
        
        // If same priority, sort by registration time (earlier first)
        return new Date(a.createdAt) - new Date(b.createdAt);
      });

      return {
        id: d._id,
        name: d._id,
        currentToken:
          sortedWaitingList.length > 0 ? sortedWaitingList[0].tokenNumber : null,
        nextToken: sortedWaitingList.length > 1 ? sortedWaitingList[1].tokenNumber : null,
        totalServed: servedList.length,
        waitingPatients: sortedWaitingList.map((p) => ({
          id: p.tokenNumber,
          tokenNumber: p.tokenNumber,
          name: p.name,
          isEmergency: p.isEmergency,
          isSeniorCitizen: p.isSeniorCitizen,
          registrationTime: p.createdAt,
        })),
        servingPatients: servingList.map((p) => ({
          id: p.tokenNumber,
          tokenNumber: p.tokenNumber,
          name: p.name,
          isEmergency: p.isEmergency,
          isSeniorCitizen: p.isSeniorCitizen,
          registrationTime: p.createdAt,
        })),
      };
    });

    res.json(formatted);
  } catch (err) {
    console.error("Error fetching departments:", err);
    res.status(500).json({ message: "Error fetching departments" });
  }
});

// --- Call next patient for a department ---
app.post("/api/departments/:department/call-next", async (req, res) => {
  try {
    const { department } = req.params;
    if (!department) {
      return res.status(400).json({ message: "Department is required" });
    }

    // Complete any patients currently in progress for this department
    const completeResult = await Patient.updateMany(
      { department, status: "In Progress" },
      { $set: { status: "Completed" } },
    );

    // Pick the next waiting patient by priority: Emergency > Senior Citizen > Normal, then by registration time
    const waitingPatients = await Patient.find({ department, status: "Waiting" });
    
    if (waitingPatients.length === 0) {
      return res.status(200).json({
        message: "No patients waiting in this department",
        completedCount: completeResult.modifiedCount || 0,
        inProgress: null,
      });
    }
    
    // Sort by priority: Emergency = 3, Senior = 2, Normal = 1, then by registration time
    const sortedPatients = waitingPatients.sort((a, b) => {
      const getPriority = (patient) => {
        if (patient.isEmergency) return 3;
        if (patient.isSeniorCitizen) return 2;
        return 1;
      };
      
      const priorityA = getPriority(a);
      const priorityB = getPriority(b);
      
      // Sort by priority first (higher priority first)
      if (priorityA !== priorityB) {
        return priorityB - priorityA;
      }
      
      // If same priority, sort by registration time (earlier first)
      return new Date(a.createdAt) - new Date(b.createdAt);
    });
    
    const nextPatient = sortedPatients[0];

    nextPatient.status = "In Progress";
    await nextPatient.save();

    return res.json({
      message: "Next patient moved to In Progress",
      completedCount: completeResult.modifiedCount || 0,
      inProgress: {
        id: nextPatient.tokenNumber,
        tokenNumber: nextPatient.tokenNumber,
        name: nextPatient.name,
        isEmergency: nextPatient.isEmergency,
        isSeniorCitizen: nextPatient.isSeniorCitizen,
        registrationTime: nextPatient.createdAt,
        department: nextPatient.department,
        status: nextPatient.status,
      },
    });
  } catch (err) {
    console.error("Error calling next patient:", err);
    return res.status(500).json({ message: "Internal server error" });
  }
});

// --- Complete a patient by token ---
app.post("/api/patients/:token/complete", async (req, res) => {
  try {
    const { token } = req.params;
    if (!token) {
      return res.status(400).json({ message: "Token is required" });
    }

    const patient = await Patient.findOne({ tokenNumber: token });
    if (!patient) {
      return res.status(404).json({ message: "Patient not found" });
    }

    // Only change status if not already completed
    if (patient.status !== "Completed") {
      patient.status = "Completed";
      await patient.save();
    }

    return res.json({
      message: "Patient marked as completed",
      patient: {
        id: patient.tokenNumber,
        tokenNumber: patient.tokenNumber,
        name: patient.name,
        department: patient.department,
        status: patient.status,
      },
    });
  } catch (err) {
    console.error("Error completing patient:", err);
    return res.status(500).json({ message: "Internal server error" });
  }
});

// health
app.get("/api/health", (_, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
});
