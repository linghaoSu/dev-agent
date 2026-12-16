CREATE TABLE "ProjectTestEgress" (
  "projectId" INTEGER NOT NULL PRIMARY KEY,
  "origins" TEXT[] NOT NULL CHECK (cardinality("origins") BETWEEN 1 AND 8),
  "updatedAt" TIMESTAMP(3) NOT NULL
);
