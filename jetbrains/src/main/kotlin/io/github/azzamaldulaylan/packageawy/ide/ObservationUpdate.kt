package io.github.azzamaldulaylan.packageawy.ide

/** A terminal hold can only be dismissed by a current, validated project read. */
data class ObservationUpdate(val pending: Boolean, val generation: Long, val terminal: Boolean = false)
