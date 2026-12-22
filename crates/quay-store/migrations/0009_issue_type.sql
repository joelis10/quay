-- Issue type name and hierarchy level (fields.issuetype.name and hierarchyLevel).

ALTER TABLE issues ADD COLUMN issue_type TEXT;
ALTER TABLE issues ADD COLUMN issue_type_level INTEGER;
