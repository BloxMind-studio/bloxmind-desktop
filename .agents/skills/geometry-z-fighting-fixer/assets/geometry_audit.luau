-- BloxMind geometry audit for Roblox Studio.
--
-- Paste this module into execute_luau together with a call, for example:
--   local GeometryAudit = (...module source...)
--   local parts = GeometryAudit.collectParts(workspace)
--   local report = GeometryAudit.audit(parts)
--   return report
-- Then review `report.issues` and `report.repairs` before any repair call.
--
-- The module never changes the DataModel during audit(). apply() only performs repairs that are
-- provably safe: deleting an exact duplicate part, or separating a layered part by 0.001 studs.

local GeometryAudit = {}
local EPS = 1e-4
local LAYER_STEP = 0.001
local CRITICAL = { z_fighting = true, normal = true }

local function near(a, b, epsilon)
	return math.abs(a - b) <= (epsilon or EPS)
end

local function round(value)
	if near(value, 0, 1e-6) then return 0 end
	return math.floor(value * 10000 + 0.5) / 10000
end

local function vectorKey(vector)
	return round(vector.X) .. "," .. round(vector.Y) .. "," .. round(vector.Z)
end

local function cframeKey(cframe)
	local p = cframe.Position
	local r = cframe:ToEulerAnglesXYZ()
	return vectorKey(p) .. "|" .. round(r.X) .. "," .. round(r.Y) .. "," .. round(r.Z)
end

local function bounds(part)
	local size = part.Size / 2
	local minimum = Vector3.new(math.huge, math.huge, math.huge)
	local maximum = Vector3.new(-math.huge, -math.huge, -math.huge)
	for _, x in ipairs({ -size.X, size.X }) do
		for _, y in ipairs({ -size.Y, size.Y }) do
			for _, z in ipairs({ -size.Z, size.Z }) do
				local point = part.CFrame:PointToWorldSpace(Vector3.new(x, y, z))
				minimum = Vector3.new(math.min(minimum.X, point.X), math.min(minimum.Y, point.Y), math.min(minimum.Z, point.Z))
				maximum = Vector3.new(math.max(maximum.X, point.X), math.max(maximum.Y, point.Y), math.max(maximum.Z, point.Z))
			end
		end
	end
	return { min = minimum, max = maximum }
end

local function overlaps(a, b)
	for _, axis in ipairs({ "X", "Y", "Z" }) do
		local aFlat = (a.max[axis] - a.min[axis]) <= EPS
		local bFlat = (b.max[axis] - b.min[axis]) <= EPS
		if aFlat or bFlat then
			if not near(a.min[axis], b.min[axis]) then return false end
		elseif math.min(a.max[axis], b.max[axis]) - math.max(a.min[axis], b.min[axis]) <= EPS then
			return false
		end
	end
	return true
end

local function describe(part)
	local boundsBox = bounds(part)
	return {
		object = part,
		name = part:GetFullName(),
		className = part.ClassName,
		cframe = part.CFrame,
		position = part.Position,
		size = part.Size,
		material = tostring(part.Material),
		transparency = part.Transparency,
		anchored = part.Anchored,
		intentional = part:GetAttribute("ZFixIntentional") == true,
		layer = tonumber(part:GetAttribute("ZFixLayer")) or 0,
		bounds = boundsBox,
	}
end

function GeometryAudit.collectParts(root)
	local parts = {}
	for _, descendant in ipairs(root:GetDescendants()) do
		if descendant:IsA("BasePart") then
			table.insert(parts, describe(descendant))
		end
	end
	return parts
end

local function issue(kind, severity, objects, detail, extra)
	local result = {
		id = kind .. ":" .. table.concat(objects, ","),
		type = kind,
		severity = severity,
		objects = objects,
		detail = detail,
	}
	if extra then
		for key, value in pairs(extra) do result[key] = value end
	end
	return result
end

function GeometryAudit.audit(parts, options)
	options = options or {}
	local epsilon = options.epsilon or EPS
	EPS = epsilon
	local issues = {}

	for i = 1, #parts do
		for j = i + 1, #parts do
			local left, right = parts[i], parts[j]
			local sameObject = left.className == right.className
				and cframeKey(left.cframe) == cframeKey(right.cframe)
				and vectorKey(left.size) == vectorKey(right.size)
				and left.material == right.material
				and near(left.transparency, right.transparency, epsilon)

			if sameObject then
				table.insert(issues, issue("duplicate_object", "warning", { left.name, right.name },
					"Two parts occupy the same space with the same material."))
			elseif overlaps(left.bounds, right.bounds) then
				if (left.transparency > 0 or right.transparency > 0) then
					table.insert(issues, issue("transparency", "warning", { left.name, right.name },
						"Transparent parts overlap; render order is unreliable."))
				elseif left.intentional or right.intentional then
					table.insert(issues, issue("coplanar", "info", { left.name, right.name },
						"Intentional layered parts share a surface."))
				else
					-- A shared min or max on an axis means coplanar exterior faces.
					local sharedAxis = nil
					for _, axis in ipairs({ "X", "Y", "Z" }) do
						if near(left.bounds.min[axis], right.bounds.min[axis], epsilon)
							or near(left.bounds.max[axis], right.bounds.max[axis], epsilon) then
							sharedAxis = axis
							break
						end
					end
					if sharedAxis then
						local above = left.layer > right.layer and left or right
						local below = left.layer > right.layer and right or left
						local extra = nil
						if left.layer ~= right.layer then
							extra = { safeLayerOffset = { above = above.name, below = below.name,
								axis = sharedAxis, distance = LAYER_STEP } }
						end
						table.insert(issues, issue("z_fighting", "critical", { left.name, right.name },
							"Two parts have coplanar exterior faces.", extra))
					else
						table.insert(issues, issue("intersection", "warning", { left.name, right.name },
							"Two parts occupy the same volume."))
					end
				end
			end
		end
	end

	-- Parts normally do not expose face normals. Honour explicit data when the agent supplies it.
	for _, part in ipairs(parts) do
		for _, normal in ipairs(part.normals or {}) do
			if normal.inverted then
				table.insert(issues, issue("normal", "critical", { part.name },
					"Face " .. tostring(normal.id) .. " has an inverted normal."))
			end
		end
	end

	local touched = {}
	for _, part in ipairs(parts) do
		if near(part.bounds.min.Y, 0, epsilon) then touched[part.name] = true end
	end
	for _, entry in ipairs(issues) do
		for _, name in ipairs(entry.objects) do touched[name] = true end
	end
	for _, part in ipairs(parts) do
		if not part.intentional and not touched[part.name] then
			table.insert(issues, issue("floating", "info", { part.name },
				"Part is disconnected from the ground and from other parts."))
		end
	end

	local types = {}
	for _, entry in ipairs(issues) do types[entry.type] = true end
	local typeList = {}
	for kind in pairs(types) do table.insert(typeList, kind) end
	table.sort(typeList)

	return {
		ok = true,
		issues = issues,
		issue_count = #issues,
		types = typeList,
		repairs = GeometryAudit.plan(parts, issues),
	}
end

function GeometryAudit.plan(parts, issues)
	local byName = {}
	for _, part in ipairs(parts) do byName[part.name] = part end
	local repairs = {}
	for _, entry in ipairs(issues) do
		local name = entry.objects[1]
		local part = byName[name]
		if entry.type == "duplicate_object" and #entry.objects == 2 then
			local other = byName[entry.objects[2]]
			if part and other and not part.intentional and not other.intentional
				and not other.anchored and #other.object:GetChildren() == 0 then
				table.insert(repairs, { type = "merge_duplicate_object", object = name,
					remove = entry.objects[2] })
			else
				table.insert(repairs, { type = "manual", object = name,
					note = "duplicate is anchored, intentional, or has children" })
			end
		elseif entry.type == "z_fighting" and entry.safeLayerOffset then
			table.insert(repairs, { type = "offset_layer", object = entry.safeLayerOffset.above,
				axis = entry.safeLayerOffset.axis, distance = entry.safeLayerOffset.distance })
		else
			table.insert(repairs, { type = "manual", object = name,
				note = entry.type .. " has no safe automatic repair in Studio" })
		end
	end
	return repairs
end

function GeometryAudit.apply(parts, repairs)
	local byName = {}
	for _, part in ipairs(parts) do byName[part.name] = part end
	local applied = {}
	for _, repair in ipairs(repairs) do
		local part = byName[repair.object]
		if not part or part.intentional then continue end
		if repair.type == "merge_duplicate_object" then
			local victim = byName[repair.remove]
			if victim and victim.object.Parent and not victim.intentional and not victim.anchored
				and #victim.object:GetChildren() == 0 then
				victim.object:Destroy()
				table.insert(applied, repair)
			end
		elseif repair.type == "offset_layer" and part.object.Parent and not part.anchored then
			local offset = Vector3.new(0, 0, 0)
			if repair.axis == "X" then offset = Vector3.new(repair.distance, 0, 0) end
			if repair.axis == "Y" then offset = Vector3.new(0, repair.distance, 0) end
			if repair.axis == "Z" then offset = Vector3.new(0, 0, repair.distance) end
			part.object.CFrame = part.object.CFrame + offset
			table.insert(applied, repair)
		end
	end
	return applied
end

function GeometryAudit.validate(before, after, issues)
	local remaining = GeometryAudit.audit(after).issues
	local beforeKeys = {}
	for _, entry in ipairs(issues) do beforeKeys[entry.id] = true end
	local introduced = {}
	local criticalBefore, criticalAfter = 0, 0
	for _, entry in ipairs(issues) do if CRITICAL[entry.type] then criticalBefore += 1 end end
	for _, entry in ipairs(remaining) do
		if not beforeKeys[entry.id] then table.insert(introduced, entry) end
		if CRITICAL[entry.type] then criticalAfter += 1 end
	end
	return {
		passed = #introduced == 0 and criticalAfter <= criticalBefore,
		remaining = remaining,
		introduced = introduced,
	}
end

return GeometryAudit
